/**
 * opencode-cliproxy — autodiscovered CLIProxyAPI models for OpenCode (v2).
 *
 * Mirrors the pi cliproxyapi-models extension: availability comes from the
 * proxy's OpenAI-shaped `GET /v1/models`; limits, display names, input
 * modalities, and reasoning efforts come from its Codex-shaped extended
 * catalog, `GET /v1/models?client_version=1` — the maintainer-documented
 * endpoint for that metadata.
 *
 * A model is registered only when BOTH sources describe it. An advertised id
 * without catalog metadata is reported as missing (never registered with
 * guessed limits), so nothing silently runs with a wrong context window.
 * Costs are zero: the proxy reports no pricing, and subscription-backed
 * routes have none.
 *
 * The provider is registered via ctx.provider.transform with the
 * openai-compatible runtime, and the list is refreshed every refreshMs —
 * `ctx.provider.reload()` publishes new models in /models without a restart
 * and drops models whose channels were removed.
 *
 * Auth: the CLIProxyAPI client api key is read from the first set variable in
 * apiKeyEnv (default $CLI_PROXY_API_KEY, then $CLIPROXY_API_KEY); without one,
 * from the first authFiles entry that stores a key for providerID (default:
 * OpenCode's auth.json, then Pi's). The fallback matters where OpenCode does
 * not inherit a login shell's environment, such as under bb's system service.
 * Never put the key in opencode.jsonc — this directory is tracked in dotfiles.
 *
 * Inert unless registered in `plugins`; this repo enables it in
 * opencode/opencode.jsonc with:
 *   "plugins": [{ "package": "./plugins/opencode-cliproxy", "options": {} }]
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Model, Plugin } from "@opencode/plugin";
import {
	buildDiscovery,
	defaultAuthFiles,
	storedKey,
	isChatModel,
	parseAvailability,
	parseCatalog,
	type CatalogEntry,
} from "./lib.ts";

export interface Options {
	/** Master switch; false skips the plugin entirely. Default true. */
	enabled?: boolean;
	/** CLIProxyAPI OpenAI-compatible base URL, including /v1. */
	baseURL?: string;
	/** Env var(s) holding the client api key; the first set one wins. */
	apiKeyEnv?: string | string[];
	/** auth.json files to read the key from when no apiKeyEnv variable is set; [] disables. */
	authFiles?: string[];
	/** OpenCode provider id (model references become <providerID>/<model>). */
	providerID?: string;
	/** Display name in /models. */
	displayName?: string;
	/** Discovery refresh interval in ms; 0 disables polling. Default 5 minutes. */
	refreshMs?: number;
	/** Per-request timeout in ms. Default 5000. */
	timeoutMs?: number;
}

interface Resolved {
	baseURL: string;
	apiKeyEnv: string[];
	authFiles: string[];
	providerID: string;
	displayName: string;
	refreshMs: number;
	timeoutMs: number;
}

function resolveOptions(raw: unknown): Resolved {
	const o = (raw ?? {}) as Options;
	return {
		baseURL: (o.baseURL ?? "http://127.0.0.1:8317/v1").replace(/\/+$/, ""),
		apiKeyEnv:
			o.apiKeyEnv === undefined
				? ["CLI_PROXY_API_KEY", "CLIPROXY_API_KEY"]
				: Array.isArray(o.apiKeyEnv)
					? o.apiKeyEnv
					: [o.apiKeyEnv],
		authFiles: Array.isArray(o.authFiles)
			? o.authFiles.map((file) => file.replace(/^~(?=\/|$)/, homedir()))
			: defaultAuthFiles(process.env, homedir()),
		providerID: o.providerID ?? "cliproxyapi",
		displayName: o.displayName ?? "CLIProxyAPI",
		refreshMs: typeof o.refreshMs === "number" && o.refreshMs >= 0 ? o.refreshMs : 300_000,
		timeoutMs: typeof o.timeoutMs === "number" && o.timeoutMs > 0 ? o.timeoutMs : 5_000,
	};
}

const warn = (message: string) => console.warn(`[opencode-cliproxy] ${message}`);

/**
 * The client api key: the first set apiKeyEnv variable, else the first auth
 * file storing one for providerID. Unreadable or missing files are skipped.
 */
function resolveApiKey(o: Resolved): string | undefined {
	for (const name of o.apiKeyEnv) {
		const value = process.env[name];
		if (value) return value;
	}
	for (const file of o.authFiles) {
		let auth: unknown;
		try {
			auth = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		const key = storedKey(auth, o.providerID);
		if (key) return key;
	}
	return undefined;
}

async function getJson(
	url: string,
	headers: Record<string, string>,
	timeoutMs: number,
): Promise<unknown> {
	const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
	if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
	return response.json();
}

/** Both endpoints in parallel; the key is resolved per refresh so env and auth file changes apply. */
async function discover(
	o: Resolved,
): Promise<{ ids: string[]; catalog: Map<string, CatalogEntry> }> {
	const apiKey = resolveApiKey(o);
	const headers: Record<string, string> = {
		Accept: "application/json",
		...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
	};
	const [availability, catalogPayload] = await Promise.all([
		getJson(`${o.baseURL}/models`, headers, o.timeoutMs),
		getJson(`${o.baseURL}/models?client_version=1`, headers, o.timeoutMs),
	]);
	return { ids: parseAvailability(availability), catalog: parseCatalog(catalogPayload) };
}

/**
 * Model.Info from a catalog entry: authoritative limits and modalities, and
 * one variant per advertised reasoning effort (`model#high` and friends send
 * `reasoning_effort` in the request body).
 */
function toModelInfo(entry: CatalogEntry, o: Resolved) {
	const info = Model.Info.default(o.providerID, entry.id);
	info.name = entry.name;
	info.limit = { context: entry.contextWindow, output: entry.maxTokens };
	info.capabilities.input = entry.input;
	if (entry.efforts.length > 0) {
		info.variants = entry.efforts.map((effort) => ({
			id: effort,
			body: { reasoning_effort: effort },
		}));
	}
	return info;
}

export default Plugin.define({
	id: "opencode-cliproxy",
	async setup(ctx) {
		const o = resolveOptions(ctx.options);
		if ((ctx.options as Options)?.enabled === false) return;

		const apiKey = resolveApiKey(o);
		if (!apiKey)
			warn(
				`none of $${o.apiKeyEnv.join(", $")} is set and no auth file stores a "${o.providerID}" key; discovery and requests go out unauthenticated`,
			);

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
		let lastMissing = "";
		const refresh = async (): Promise<boolean> => {
			let discovery;
			try {
				discovery = await discover(o);
			} catch (error) {
				warn(`discovery failed, keeping the last inventory (${String(error)})`);
				return false;
			}
			const candidates = discovery.ids.filter(isChatModel);
			const { missing } = buildDiscovery(candidates, discovery.catalog);
			const models: ReturnType<typeof toModelInfo>[] = [];
			for (const id of candidates) {
				const entry = discovery.catalog.get(id);
				if (entry) models.push(toModelInfo(entry, o));
			}
			source.models = models;
			if (missing.length > 0 && missing.join("\n") !== lastMissing) {
				warn(
					`${missing.length} advertised model(s) without catalog metadata, not registered: ${missing.join(", ")}`,
				);
			}
			lastMissing = missing.join("\n");
			// Content key covers ids AND the catalog-fed values, so a catalog that
			// arrives (or changes) later republishes even with a stable id list.
			const content = JSON.stringify(
				source.models.map((m) => [
					m.id,
					m.name,
					m.limit.context,
					m.limit.output,
					m.variants.map((v) => v.id),
				]),
			);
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
