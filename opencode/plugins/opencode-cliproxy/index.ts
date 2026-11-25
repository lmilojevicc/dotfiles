/**
 * opencode-cliproxy — autodiscovered CLIProxyAPI models for OpenCode (v2).
 *
 * OpenCode has built-in local discovery for Ollama, LM Studio and vLLM only;
 * every other OpenAI-compatible endpoint (CLIProxyAPI included) is documented
 * as "list models explicitly". This plugin gives CLIProxyAPI the same
 * discovery the local runtimes get:
 *
 * - At startup it reads `GET <baseURL>/models` (OpenAI list format), which
 *   CLIProxyAPI answers with every model across all logged-in channels.
 * - Each id is enriched from the models.dev catalog (the same catalog
 *   OpenCode itself uses): display name, context/output limits, tool support
 *   and costs. Effort suffixes like `-high` / `-thinking` are stripped before
 *   the lookup; ids the catalog does not know get conservative fallbacks, so
 *   discovery never blocks on a catalog miss.
 * - The provider is registered via ctx.provider.transform with the
 *   openai-compatible runtime, and the list is refreshed every refreshMs —
 *   `ctx.provider.reload()` publishes new models in /models without a
 *   restart and drops models whose channels were removed.
 *
 * Auth: CLIProxyAPI's client api key is read from the environment variable
 * named by apiKeyEnv (default CLIPROXY_API_KEY). Never put the key in
 * opencode.jsonc — this directory is tracked in dotfiles.
 *
 * Inert unless registered in `plugins`; this repo enables it in
 * opencode/opencode.jsonc with:
 *   "plugins": [{ "package": "./plugins/opencode-cliproxy", "options": {} }]
 */

import { Model, Plugin } from "@opencode/plugin";
import {
	buildCatalogIndex,
	costFor,
	isChatModel,
	isChatOutput,
	limitsFor,
	lookupCatalog,
	parseModelIDs,
	type CatalogHit,
	type CatalogIndex,
	type ModelsDevAPI,
} from "./lib.ts";

export interface Options {
	/** Master switch; false skips the plugin entirely. Default true. */
	enabled?: boolean;
	/** CLIProxyAPI OpenAI-compatible base URL, including /v1. */
	baseURL?: string;
	/** Environment variable holding the CLIProxyAPI client api key. Default CLIPROXY_API_KEY. */
	apiKeyEnv?: string;
	/** OpenCode provider id (model references become <providerID>/<model>). */
	providerID?: string;
	/** Display name in /models. */
	displayName?: string;
	/** Discovery refresh interval in ms; 0 disables polling. Default 5 minutes. */
	refreshMs?: number;
	/** models.dev catalog re-fetch interval in ms. Default 6 hours. */
	catalogTtlMs?: number;
	/** Limits used for ids the catalog does not know. Default 200k/32k. */
	fallbackContext?: number;
	fallbackOutput?: number;
}

interface Resolved {
	baseURL: string;
	apiKeyEnv: string;
	providerID: string;
	displayName: string;
	refreshMs: number;
	catalogTtlMs: number;
	fallback: { context: number; output: number };
}

const MODELS_DEV_URL = "https://models.dev/api.json";
const DISCOVERY_TIMEOUT_MS = 10_000;
const CATALOG_TIMEOUT_MS = 30_000;

function resolveOptions(raw: unknown): Resolved {
	const o = (raw ?? {}) as Options;
	return {
		baseURL: (o.baseURL ?? "http://127.0.0.1:8317/v1").replace(/\/+$/, ""),
		apiKeyEnv: o.apiKeyEnv ?? "CLIPROXY_API_KEY",
		providerID: o.providerID ?? "cliproxyapi",
		displayName: o.displayName ?? "CLIProxyAPI",
		refreshMs: typeof o.refreshMs === "number" && o.refreshMs >= 0 ? o.refreshMs : 300_000,
		catalogTtlMs:
			typeof o.catalogTtlMs === "number" && o.catalogTtlMs >= 0 ? o.catalogTtlMs : 6 * 60 * 60_000,
		fallback: {
			context: o.fallbackContext ?? 200_000,
			output: o.fallbackOutput ?? 32_000,
		},
	};
}

const warn = (message: string) => console.warn(`[opencode-cliproxy] ${message}`);

/** models.dev catalog cache, shared by refreshes so polls stay cheap. */
let catalog: { index?: CatalogIndex; fetchedAt: number } = { fetchedAt: 0 };

async function loadCatalog(ttlMs: number): Promise<CatalogIndex | undefined> {
	if (catalog.index && Date.now() - catalog.fetchedAt < ttlMs) return catalog.index;
	try {
		const response = await fetch(MODELS_DEV_URL, {
			signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const api = (await response.json()) as ModelsDevAPI;
		catalog = { index: buildCatalogIndex(api), fetchedAt: Date.now() };
	} catch (error) {
		// Keep serving the stale catalog (if any); a models.dev hiccup must not
		// remove discovered models.
		if (!catalog.index)
			warn(`models.dev catalog unavailable (${String(error)}); using fallback limits`);
	}
	return catalog.index;
}

async function fetchModelIDs(baseURL: string, apiKeyEnv: string): Promise<string[]> {
	const apiKey = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
	const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
	const response = await fetch(`${baseURL}/models`, {
		headers,
		signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`HTTP ${response.status} from ${baseURL}/models`);
	return parseModelIDs(await response.json());
}

function toModelInfo(id: string, hit: CatalogHit | undefined, o: Resolved) {
	// Model.Info.default: capabilities {tools, input ["text","image"], output ["text"]},
	// limit {context 200k, output 32k}, status active, enabled true.
	const info = Model.Info.default(o.providerID, id);
	info.name = hit?.model.name ?? id;
	info.limit = limitsFor(hit, o.fallback);
	const cost = costFor(hit);
	if (cost.length > 0) info.cost = cost;
	if (hit?.model.tool_call === false) info.capabilities.tools = false;
	return info;
}

export default Plugin.define({
	id: "opencode-cliproxy",
	async setup(ctx) {
		const o = resolveOptions(ctx.options);
		if ((ctx.options as Options)?.enabled === false) return;

		const apiKey = process.env[o.apiKeyEnv];
		if (!apiKey) warn(`$${o.apiKeyEnv} is not set; discovery and requests go out unauthenticated`);

		// Same fields Provider.Info.empty(o.providerID) yields; built explicitly to
		// keep activation "enabled" (the provider registers even while no models
		// are discovered, so /models fills in as soon as CLIProxyAPI answers).
		const providerInfo = {
			id: o.providerID,
			name: o.displayName,
			activation: "enabled" as const,
			package: "@opencode/ai/providers/openai-compatible",
			settings: { baseURL: o.baseURL, ...(apiKey ? { apiKey } : {}) },
		};

		// Captured by the transform callback; ctx.provider.reload() replays the
		// transform against the refreshed array (docs: mutate source, then reload).
		const source = { models: [] as ReturnType<typeof toModelInfo>[] };

		let lastContent = "";
		const refresh = async (): Promise<boolean> => {
			let ids: string[];
			try {
				ids = await fetchModelIDs(o.baseURL, o.apiKeyEnv);
			} catch (error) {
				warn(`discovery failed, keeping the last inventory (${String(error)})`);
				return false;
			}
			const index = await loadCatalog(o.catalogTtlMs);
			source.models = ids
				.map((id) => ({ id, hit: index ? lookupCatalog(index, id) : undefined }))
				.filter(({ id, hit }) => isChatModel(id) && isChatOutput(hit))
				.sort((a, b) => a.id.localeCompare(b.id))
				.map(({ id, hit }) => toModelInfo(id, hit, o));
			// Content key covers ids AND the catalog-fed values, so a catalog that
			// arrives (or refreshes) later republishes even with a stable id list.
			const content = JSON.stringify([
				source.models.map((m) => [
					m.id,
					m.name,
					m.limit.context,
					m.limit.output,
					m.cost[0]?.input,
					m.capabilities.tools,
				]),
			]);
			const changed = lastContent !== "" && content !== lastContent;
			lastContent = content;
			return changed;
		};

		await refresh();
		console.log(
			`[opencode-cliproxy] registered ${source.models.length} model(s) from ${o.baseURL} as ${o.providerID}/<model>`,
		);

		await ctx.provider.transform((editor) => {
			editor.add({ info: providerInfo, models: source.models });
		});

		if (o.refreshMs > 0) {
			const timer = setInterval(() => {
				void refresh()
					.then((changed) => (changed ? ctx.provider.reload() : undefined))
					.catch((error) => warn(`refresh failed (${String(error)})`));
			}, o.refreshMs);
			return () => clearInterval(timer);
		}
	},
});
