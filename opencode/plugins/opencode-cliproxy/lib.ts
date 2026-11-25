/**
 * Pure helpers for opencode-cliproxy: chat-model filtering, models.dev catalog
 * matching, and limit/cost extraction. No I/O and no OpenCode imports, so tests
 * can exercise the real mapping logic without a server.
 */

/** Subset of the models.dev api.json entries this plugin reads. */
export interface CatalogModel {
	id?: string;
	name?: string;
	tool_call?: boolean;
	reasoning?: boolean;
	modalities?: { input?: string[]; output?: string[] };
	cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
	limit?: { context?: number; output?: number };
}

/** models.dev api.json shape: provider id -> provider record with a models map. */
export type ModelsDevAPI = Record<string, { models?: Record<string, CatalogModel> } | undefined>;

export interface CatalogHit {
	providerID: string;
	modelID: string;
	model: CatalogModel;
}

/**
 * CLIProxyAPI advertises every channel it routes, including non-chat ones
 * sessions cannot use. Drop them the same way OpenCode's own Ollama discovery
 * drops non-completion models.
 */
const NON_CHAT_RE =
	/embed|whisper|tts|rerank|moderation|dall-e|imagen|image|sora|veo|transcribe|guard|moderator/i;

export function isChatModel(id: string): boolean {
	return id.length > 0 && !NON_CHAT_RE.test(id);
}

/**
 * Catalog cross-check for ids the regex cannot judge: when models.dev says the
 * model's output modalities are image/video/audio only, sessions cannot use it.
 * Unknown catalog entries pass so discovery never blocks on a catalog miss.
 */
export function isChatOutput(hit: CatalogHit | undefined): boolean {
	const output = hit?.model.modalities?.output;
	if (!Array.isArray(output) || output.length === 0) return true;
	return output.includes("text");
}

/**
 * Effort/routing tokens CLIProxyAPI appends to upstream model ids. Stripped
 * one trailing token at a time before catalog lookup, so `gpt-6.1-sol-high`
 * and `kimi-k3-thinking` resolve to their base model's limits.
 */
const EFFORT_TOKENS = new Set([
	"high",
	"medium",
	"low",
	"minimal",
	"thinking",
	"non-thinking",
	"reasoning",
	"search",
]);

export function baseModelID(id: string): string {
	const parts = id.split("-");
	while (parts.length > 1 && EFFORT_TOKENS.has(parts[parts.length - 1].toLowerCase())) {
		parts.pop();
	}
	return parts.join("-");
}

function normalize(id: string): string {
	return id.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Canonical providers win when several providers ship the same model id. */
const PROVIDER_PREFERENCE = [
	"anthropic",
	"openai",
	"google",
	"google-vertex",
	"xai",
	"opencode",
	"openrouter",
];

function providerRank(providerID: string): number {
	const index = PROVIDER_PREFERENCE.indexOf(providerID);
	return index === -1 ? PROVIDER_PREFERENCE.length : index;
}

export interface CatalogIndex {
	byExact: Map<string, CatalogHit>;
	byNormalized: Map<string, CatalogHit>;
}

/**
 * Index the models.dev catalog by model id (exact and separator-free). When
 * several providers carry the same id, the canonical provider wins so limits
 * and costs come from the upstream source of truth.
 */
export function buildCatalogIndex(api: ModelsDevAPI): CatalogIndex {
	const byExact = new Map<string, CatalogHit>();
	const byNormalized = new Map<string, CatalogHit>();
	const providers = Object.entries(api ?? {})
		.filter(([id, provider]) => provider && typeof provider === "object" && provider.models && id)
		.map(([id]) => id)
		.sort((a, b) => providerRank(a) - providerRank(b) || a.localeCompare(b));

	for (const providerID of providers) {
		for (const [modelID, model] of Object.entries(api[providerID].models ?? {})) {
			if (!model || typeof model !== "object") continue;
			const hit: CatalogHit = { providerID, modelID, model };
			if (!byExact.has(modelID)) byExact.set(modelID, hit);
			const norm = normalize(modelID);
			if (norm && !byNormalized.has(norm)) byNormalized.set(norm, hit);
		}
	}
	return { byExact, byNormalized };
}

/**
 * Match a CLIProxyAPI model id against the catalog: exact id first, then the
 * effort-stripped base, then separator-free forms of both (so upstream
 * spellings like `gemini_3.8_flash` still resolve).
 */
export function lookupCatalog(index: CatalogIndex, id: string): CatalogHit | undefined {
	return (
		index.byExact.get(id) ??
		index.byExact.get(baseModelID(id)) ??
		index.byNormalized.get(normalize(id)) ??
		index.byNormalized.get(normalize(baseModelID(id)))
	);
}

/** CLIProxyAPI gives no limits; take context/output from the catalog when sane. */
export function limitsFor(
	hit: CatalogHit | undefined,
	fallback: { context: number; output: number },
): { context: number; output: number } {
	const limit = hit?.model.limit;
	const context =
		Number.isFinite(limit?.context) && (limit?.context ?? 0) > 0
			? (limit?.context as number)
			: fallback.context;
	const output =
		Number.isFinite(limit?.output) && (limit?.output ?? 0) > 0
			? (limit?.output as number)
			: fallback.output;
	return { context, output };
}

/** models.dev costs are already USD per million tokens, like Model.Info tiers. */
export function costFor(hit: CatalogHit | undefined): Array<{
	input: number;
	output: number;
	cache: { read: number; write: number };
}> {
	const cost = hit?.model.cost;
	if (!cost || typeof cost !== "object") return [];
	const input = Number(cost.input);
	const output = Number(cost.output);
	if (!Number.isFinite(input) || !Number.isFinite(output)) return [];
	return [
		{
			input,
			output,
			cache: {
				read: Number.isFinite(Number(cost.cache_read)) ? Number(cost.cache_read) : 0,
				write: Number.isFinite(Number(cost.cache_write)) ? Number(cost.cache_write) : 0,
			},
		},
	];
}

/** Parse an OpenAI-style /v1/models body into usable model ids. */
export function parseModelIDs(body: unknown): string[] {
	const list = Array.isArray((body as { data?: unknown })?.data)
		? (body as { data: unknown[] }).data
		: Array.isArray((body as { models?: unknown })?.models)
			? (body as { models: unknown[] }).models
			: [];
	const ids: string[] = [];
	for (const entry of list) {
		const id = typeof entry === "string" ? entry : (entry as { id?: unknown })?.id;
		if (typeof id === "string" && id.length > 0) ids.push(id);
	}
	return [...new Set(ids)];
}
