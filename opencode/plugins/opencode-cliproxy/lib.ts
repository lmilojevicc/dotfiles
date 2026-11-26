/**
 * Pure helpers for opencode-cliproxy: parsing the proxy's two model endpoints.
 * No I/O and no OpenCode imports, so tests exercise the real logic without a
 * server.
 *
 * Nothing here invents limits. A model is registered only when the proxy's own
 * extended catalog (`?client_version=1`) describes it; advertised ids without
 * a catalog entry are reported as missing instead of running with guessed
 * limits — the same contract as the pi cliproxyapi-models extension.
 */

/** The fields the plugin reads from the extended catalog. */
export interface CatalogEntry {
	id: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	input: ("text" | "image")[];
	/** Reasoning efforts the proxy advertises, lowercased and deduplicated. */
	efforts: string[];
}

export interface Discovery {
	/** Extended-catalog entries keyed by model id. */
	catalog: Map<string, CatalogEntry>;
	/** Advertised chat ids the catalog cannot describe; reported, not registered. */
	missing: string[];
}

const NON_CHAT_RE =
	/embed|whisper|tts|rerank|moderation|dall-e|imagen|image|sora|veo|transcribe|guard|moderator/i;

/** Non-chat channels cannot back a session, whatever the catalog says. */
export function isChatModel(id: string): boolean {
	return id.length > 0 && !NON_CHAT_RE.test(id);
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
 * Parse the OpenAI-shaped `GET /v1/models` list: the authoritative set of ids
 * the proxy serves. It carries no limits (id, object, created, owned_by).
 */
export function parseAvailability(payload: unknown): string[] {
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error(`CLIProxyAPI /v1/models response must contain a "data" array`);
	}
	const ids: string[] = [];
	for (const entry of payload.data) {
		const id = isRecord(entry) ? nonEmptyString(entry.id) : undefined;
		if (!id) throw new Error("CLIProxyAPI /v1/models returned an entry without a usable id");
		ids.push(id);
	}
	return [...new Set(ids)].sort((left, right) => left.localeCompare(right));
}

/**
 * Parse the Codex-shaped catalog behind `GET /v1/models?client_version=1`, the
 * only endpoint that publishes context window, output limit, input
 * modalities, and reasoning levels (keyed by `slug`). Entries without a usable
 * id or the two limits are dropped, so buildDiscovery reports their ids as
 * missing rather than registering invented values.
 */
export function parseCatalog(payload: unknown): Map<string, CatalogEntry> {
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		throw new Error(`CLIProxyAPI catalog (?client_version=1) must contain a "models" array`);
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
		// which keeps suffixed siblings distinguishable in /models.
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

		const efforts = [
			...new Set(
				(Array.isArray(raw.supported_reasoning_levels)
					? raw.supported_reasoning_levels
					: []
				).flatMap((value) => {
					const effort = isRecord(value) ? nonEmptyString(value.effort) : undefined;
					return effort ? [effort.toLowerCase()] : [];
				}),
			),
		];

		if (!entries.has(id)) {
			entries.set(id, {
				id,
				name,
				contextWindow,
				maxTokens,
				input: input.length > 0 ? input : ["text"],
				efforts,
			});
		}
	}
	return entries;
}

/**
 * Join the two sources: advertised chat ids the catalog describes become
 * registrations; the rest are missing and must not be registered.
 */
export function buildDiscovery(
	availableIds: string[],
	catalog: Map<string, CatalogEntry>,
): Discovery {
	const missing: string[] = [];
	for (const id of availableIds) {
		if (!catalog.has(id)) missing.push(id);
	}
	return { catalog, missing };
}

/**
 * Where a stored CLIProxyAPI key may live, in lookup order: OpenCode's own
 * auth store (`opencode auth login`), then Pi's (`PI_CODING_AGENT_DIR`, then
 * the default `~/.pi/agent`). Both map a provider id to `{ type, key }`.
 * Lets hosts that do not inherit a login shell's environment (such as a
 * system service) still authenticate.
 */
export function defaultAuthFiles(env: Record<string, string | undefined>, home: string): string[] {
	const dataHome = env.XDG_DATA_HOME?.trim() || `${home}/.local/share`;
	const files = [`${dataHome}/opencode/auth.json`];
	const piDir = env.PI_CODING_AGENT_DIR?.trim();
	if (piDir) files.push(`${piDir.replace(/^~(?=\/|$)/, home).replace(/\/+$/, "")}/auth.json`);
	files.push(`${home}/.pi/agent/auth.json`);
	return [...new Set(files)];
}

/** The api key stored for `providerID` in a parsed auth.json, if any. */
export function storedKey(auth: unknown, providerID: string): string | undefined {
	if (typeof auth !== "object" || auth === null || Array.isArray(auth)) return undefined;
	const entry = (auth as Record<string, unknown>)[providerID];
	if (typeof entry !== "object" || entry === null) return undefined;
	const key = (entry as { key?: unknown }).key;
	return typeof key === "string" && key.trim() !== "" ? key.trim() : undefined;
}
