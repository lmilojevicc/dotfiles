import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discoverModels, type DiscoveryResult } from "./discovery.ts";
import { scrubSystemPrompt } from "./prompt-scrub.ts";

export const PROVIDER_ID = "cliproxyapi";
export const PROVIDER_NAME = "CLIProxyAPI";
export const DEFAULT_BASE_URL = "http://127.0.0.1:8317/v1";

/** Short enough that a hung proxy cannot stall startup; a refused connection fails at once. */
const STARTUP_TIMEOUT_MS = 1500;

/** `RefreshModelsContext.credential` is intentionally opaque; only its key is needed here. */
function credentialKey(credential: unknown): string | undefined {
	if (typeof credential !== "object" || credential === null) return undefined;
	const key = (credential as { key?: unknown }).key;
	return typeof key === "string" && key !== "" ? key : undefined;
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function reportStartupFailure(message: string): void {
	// A TUI owns stdout/stderr, so only headless hosts get the startup warning.
	if (!process.stdout.isTTY)
		console.error(`cli proxy api: model discovery failed at startup: ${message}`);
}

/**
 * Registers the CLIProxyAPI provider and discovers its models. `models.json` cannot do
 * this: it accepts only a static `models` array, and Pi's only discovery hook is
 * `refreshModels` on a registered provider.
 *
 * Availability comes from the proxy's OpenAI-shaped `/v1/models`; limits, modalities,
 * and reasoning levels come from its Codex-shaped `/v1/models?client_version=1` catalog,
 * the endpoint the proxy maintainer documents for extended metadata.
 *
 * The factory fetches once so the list is ready before startup model selection and
 * `pi --list-models`; later model refreshes repeat the same discovery.
 */
export default async function cliproxyapiModels(pi: ExtensionAPI): Promise<void> {
	const baseUrl = process.env.CLIPROXYAPI_BASE_URL ?? DEFAULT_BASE_URL;
	const configuredKey = process.env.CLI_PROXY_API_KEY;
	let lastResult: DiscoveryResult = { models: [], missing: [] };
	try {
		lastResult = await discoverModels({
			baseUrl,
			apiKey: configuredKey,
			timeoutMs: STARTUP_TIMEOUT_MS,
		});
	} catch (error) {
		reportStartupFailure(describeError(error));
	}

	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_NAME,
		baseUrl,
		apiKey: "$CLI_PROXY_API_KEY",
		authHeader: true,
		// shortcut: every model uses openai-completions; add per-model routing when the
		// proxy serves Codex/Responses-only models that need openai-responses.
		api: "openai-completions",
		models: lastResult.models,
		async refreshModels(context) {
			// Offline/cache-only refresh keeps the last known list; there is no disk snapshot.
			if (!context.allowNetwork) return lastResult.models;
			const apiKey = credentialKey(context.credential) ?? process.env.CLI_PROXY_API_KEY;
			lastResult = await discoverModels({
				baseUrl: context.baseUrl ?? baseUrl,
				apiKey,
				signal: context.signal,
			});
			if (lastResult.missing.length > 0 && !process.stdout.isTTY) {
				console.error(
					`cli proxy api: ${lastResult.missing.length} advertised model(s) without catalog metadata, not registered: ${lastResult.missing.join(", ")}`,
				);
			}
			return lastResult.models;
		},
	});

	// The startup fetch above sees only $CLI_PROXY_API_KEY. A key stored in auth.json reaches
	// `refreshModels` as `context.credential`, but Pi runs that refresh on its own only in the
	// TUI; in RPC (bb), JSON and print mode nothing would ever list the models. Ask the registry
	// to refresh this provider once a session exists, so Pi resolves the stored key itself.
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode === "tui" || lastResult.models.length > 0) return;
		try {
			const { errors } = await ctx.modelRegistry.refresh({
				providers: [PROVIDER_ID],
				allowNetwork: true,
				force: true,
			});
			const error = errors.get(PROVIDER_ID);
			if (error) reportStartupFailure(describeError(error));
		} catch (error) {
			reportStartupFailure(describeError(error));
		}
	});

	// Antigravity blocks prompts that name Pi as the harness (see prompt-scrub.ts).
	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_ID) return;
		const systemPrompt = scrubSystemPrompt(event.systemPrompt);
		return systemPrompt === event.systemPrompt ? undefined : { systemPrompt };
	});

	pi.registerCommand("cliproxyapi-models", {
		description: "Show CLIProxyAPI model discovery status",
		handler: async (_args, ctx) => {
			const { models, missing } = lastResult;
			const registered = models.map((model) => model.id).join(", ") || "none";
			const skipped = missing.join(", ") || "none";
			ctx.ui.notify(
				`${PROVIDER_NAME}: ${models.length} model(s) registered — ${registered}\nSkipped (no catalog metadata): ${skipped}`,
				missing.length > 0 ? "warning" : "info",
			);
		},
	});
}
