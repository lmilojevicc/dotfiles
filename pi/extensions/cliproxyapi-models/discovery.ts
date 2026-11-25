import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** Chat member of Pi's provider model union, which is the only kind discovered here. */
export type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;
type ThinkingLevelMap = NonNullable<ChatModelConfig["thinkingLevelMap"]>;

/** Pi's thinking levels; one the catalog does not advertise is published as unavailable. */
export const PI_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export interface CatalogEntry {
	id: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	input: ("text" | "image")[];
	/** Reasoning efforts the proxy advertises for this model. */
	efforts: string[];
}

export interface DiscoveryResult {
	models: ChatModelConfig[];
	/** Advertised IDs the catalog cannot describe; they are not registered. */
	missing: string[];
}

export interface DiscoverOptions {
	baseUrl: string;
	apiKey?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Parse the OpenAI-shaped `GET /v1/models` list, which is the authoritative set of
 * model IDs the proxy serves. It carries no limits: id, object, created, owned_by.
 */
export function parseAvailability(payload: unknown): string[] {
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error('CLIProxyAPI /v1/models response must contain a "data" array.');
	}
	const ids: string[] = [];
	for (const entry of payload.data) {
		const id = isRecord(entry) ? nonEmptyString(entry.id) : undefined;
		if (!id) throw new Error("CLIProxyAPI /v1/models returned an entry without a usable id.");
		ids.push(id);
	}
	return [...new Set(ids)].sort((left, right) => left.localeCompare(right));
}

/**
 * Parse the Codex-shaped catalog behind `GET /v1/models?client_version=1`, the only
 * CLIProxyAPI endpoint that publishes context window, output limit, input modalities,
 * and reasoning levels (it uses `slug` instead of `id`).
 *
 * Entries without a usable ID or the two limits are dropped; `buildModelConfigs` then
 * reports their IDs as missing rather than registering invented values.
 */
export function parseCatalog(payload: unknown): Map<string, CatalogEntry> {
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		throw new Error(
			'CLIProxyAPI catalog response (?client_version=1) must contain a "models" array.',
		);
	}
	const entries = new Map<string, CatalogEntry>();
	for (const raw of payload.models) {
		if (!isRecord(raw)) continue;
		const id = nonEmptyString(raw.slug) ?? nonEmptyString(raw.id);
		const contextWindow =
			positiveNumber(raw.context_window) ?? positiveNumber(raw.max_context_window);
		const maxTokens = positiveNumber(raw.max_tokens);
		if (!id || !contextWindow || !maxTokens) continue;

		const display = nonEmptyString(raw.display_name);
		const description = nonEmptyString(raw.description);
		// The description carries the thinking variant ("Gemini 4 Hydrogen (XHigh)"),
		// which keeps suffixed siblings distinguishable in /model.
		const name =
			description &&
			display &&
			description.startsWith(display) &&
			description.length > display.length
				? description
				: (display ?? description ?? id);

		const modalities = Array.isArray(raw.input_modalities)
			? raw.input_modalities.filter((value): value is string => typeof value === "string")
			: [];
		const input = (["text", "image"] as const).filter((value) => modalities.includes(value));

		const efforts = Array.isArray(raw.supported_reasoning_levels)
			? [
					...new Set(
						raw.supported_reasoning_levels.flatMap((value) => {
							const effort = isRecord(value) ? nonEmptyString(value.effort) : undefined;
							return effort ? [effort.toLowerCase()] : [];
						}),
					),
				]
			: [];

		if (entries.has(id)) continue;
		entries.set(id, {
			id,
			name,
			contextWindow,
			maxTokens,
			input: input.length > 0 ? input : ["text"],
			efforts,
		});
	}
	return entries;
}

/** Publish only the levels the proxy advertises; the rest are hidden in /thinking. */
export function thinkingLevelMap(efforts: string[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = {};
	for (const level of PI_THINKING_LEVELS) map[level] = efforts.includes(level) ? level : null;
	return map;
}

export function buildModelConfigs(
	availableIds: string[],
	catalog: Map<string, CatalogEntry>,
): DiscoveryResult {
	const models: ChatModelConfig[] = [];
	const missing: string[] = [];
	for (const id of availableIds) {
		const entry = catalog.get(id);
		if (!entry) {
			missing.push(id);
			continue;
		}
		models.push({
			id: entry.id,
			name: entry.name,
			reasoning: entry.efforts.length > 0,
			...(entry.efforts.length > 0 ? { thinkingLevelMap: thinkingLevelMap(entry.efforts) } : {}),
			input: entry.input,
			cost: { ...ZERO_COST },
			contextWindow: entry.contextWindow,
			maxTokens: entry.maxTokens,
		});
	}
	return { models, missing };
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function getJson(
	url: string,
	headers: Record<string, string>,
	signal: AbortSignal,
	fetchImpl: typeof fetch,
): Promise<unknown> {
	const response = await fetchImpl(url, { headers, signal });
	if (!response.ok)
		throw new Error(`CLIProxyAPI request failed: HTTP ${response.status} for ${url}`);
	return response.json();
}

/**
 * Read availability from `/v1/models` and metadata from `/v1/models?client_version=1`,
 * then keep only IDs the catalog can describe.
 */
export async function discoverModels(options: DiscoverOptions): Promise<DiscoveryResult> {
	const base = options.baseUrl.replace(/\/+$/, "");
	const headers: Record<string, string> = { Accept: "application/json" };
	if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
	const fetchImpl = options.fetchImpl ?? fetch;
	const signal = requestSignal(options.signal, options.timeoutMs ?? 5000);

	const [availabilityPayload, catalogPayload] = await Promise.all([
		getJson(`${base}/models`, headers, signal, fetchImpl),
		getJson(`${base}/models?client_version=1`, headers, signal, fetchImpl),
	]);

	return buildModelConfigs(parseAvailability(availabilityPayload), parseCatalog(catalogPayload));
}
