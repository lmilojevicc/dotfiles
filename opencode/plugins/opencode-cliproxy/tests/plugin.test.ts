import { describe, expect, test } from "bun:test";
import {
	baseModelID,
	buildCatalogIndex,
	costFor,
	isChatModel,
	isChatOutput,
	limitsFor,
	lookupCatalog,
	parseModelIDs,
	type ModelsDevAPI,
} from "../lib.ts";
import plugin from "../index.ts";

const CATALOG: ModelsDevAPI = {
	openrouter: {
		models: {
			"claude-sonnet-5-5": {
				name: "Claude Sonnet 5.5 (openrouter)",
				limit: { context: 1111, output: 2222 },
			},
		},
	},
	anthropic: {
		models: {
			"claude-sonnet-5-5": {
				name: "Claude Sonnet 5.5",
				tool_call: true,
				cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
				limit: { context: 200_000, output: 64_000 },
			},
		},
	},
	openai: {
		models: {
			"gpt-6.1-sol": { name: "GPT-6.1 Sol", limit: { context: 500_000, output: 128_000 } },
			"text-embedding-3-large": { name: "Embeddings", limit: { context: 8192, output: 8192 } },
			"gpt-image-1": { name: "GPT Image 1", modalities: { output: ["image"] } },
			"silent-painter": {
				name: "Image-only under an innocuous id",
				modalities: { output: ["image"] },
			},
		},
	},
};

describe("isChatModel", () => {
	test("keeps chat models", () => {
		expect(isChatModel("claude-sonnet-5-5")).toBe(true);
		expect(isChatModel("gpt-6.1-sol-high")).toBe(true);
		expect(isChatModel("gemini-3.8-flash")).toBe(true);
	});

	test("drops non-chat channels", () => {
		expect(isChatModel("text-embedding-3-large")).toBe(false);
		expect(isChatModel("whisper-1")).toBe(false);
		expect(isChatModel("veo-3")).toBe(false);
		expect(isChatModel("gpt-image-1")).toBe(false);
	});
});

describe("isChatOutput", () => {
	test("catalog output modalities override a chat-shaped id", () => {
		const index = buildCatalogIndex(CATALOG);
		expect(isChatOutput(lookupCatalog(index, "silent-painter"))).toBe(false);
		expect(isChatOutput(lookupCatalog(index, "gpt-6.1-sol"))).toBe(true);
		expect(isChatOutput(undefined)).toBe(true);
	});
});

describe("baseModelID", () => {
	test("strips effort tokens", () => {
		expect(baseModelID("gpt-6.1-sol-high")).toBe("gpt-6.1-sol");
		expect(baseModelID("kimi-k3-thinking")).toBe("kimi-k3");
		expect(baseModelID("claude-sonnet-5-5-low")).toBe("claude-sonnet-5-5");
	});

	test("keeps ids without effort tokens intact", () => {
		expect(baseModelID("gemini-3.8-flash")).toBe("gemini-3.8-flash");
		expect(baseModelID("gpt-6.1-sol")).toBe("gpt-6.1-sol");
	});
});

describe("catalog", () => {
	const index = buildCatalogIndex(CATALOG);

	test("canonical provider wins for shared ids", () => {
		const hit = lookupCatalog(index, "claude-sonnet-5-5");
		expect(hit?.providerID).toBe("anthropic");
	});

	test("matches through effort suffixes", () => {
		expect(lookupCatalog(index, "gpt-6.1-sol-high")?.modelID).toBe("gpt-6.1-sol");
	});

	test("unknown ids miss instead of guessing", () => {
		expect(lookupCatalog(index, "totally-unknown-model")).toBeUndefined();
	});

	test("limits fall back when the catalog has none", () => {
		const fallback = { context: 123_000, output: 4_000 };
		expect(limitsFor(lookupCatalog(index, "gpt-6.1-sol"), fallback)).toEqual({
			context: 500_000,
			output: 128_000,
		});
		expect(limitsFor(undefined, fallback)).toEqual(fallback);
		// Zeroed catalog limits are treated as unknown.
		expect(
			limitsFor(
				{ providerID: "p", modelID: "m", model: { limit: { context: 0, output: 0 } } },
				fallback,
			),
		).toEqual(fallback);
	});

	test("costs map from models.dev fields with zeroed cache defaults", () => {
		expect(costFor(lookupCatalog(index, "claude-sonnet-5-5"))).toEqual([
			{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
		]);
		expect(costFor(undefined)).toEqual([]);
		expect(
			costFor({ providerID: "p", modelID: "m", model: { cost: { input: 1, output: 2 } } }),
		).toEqual([{ input: 1, output: 2, cache: { read: 0, write: 0 } }]);
	});
});

describe("parseModelIDs", () => {
	test("reads OpenAI list bodies and dedupes", () => {
		expect(parseModelIDs({ data: [{ id: "a" }, { id: "b" }, { id: "a" }] })).toEqual(["a", "b"]);
	});

	test("tolerates Ollama-style bodies and junk", () => {
		expect(parseModelIDs({ models: ["a", { id: "b" }, { nope: 1 }] })).toEqual(["a", "b"]);
		expect(parseModelIDs({})).toEqual([]);
		expect(parseModelIDs(null)).toEqual([]);
	});
});

describe("plugin setup", () => {
	interface Registered {
		info: Record<string, unknown>;
		models: Array<Record<string, unknown>>;
	}

	async function setupWith(overrides: Record<string, unknown> = {}) {
		const registered: Registered[] = [];
		const reloads = { count: 0 };
		const requests: Array<{ url: string; headers: Record<string, string> }> = [];

		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const headers = Object.fromEntries(new Headers(init?.headers).entries()) as Record<
				string,
				string
			>;
			requests.push({ url, headers });
			if (url.endsWith("/models")) {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "claude-sonnet-5-5" },
							{ id: "gpt-6.1-sol-high" },
							{ id: "text-embedding-3-large" },
							{ id: "gpt-image-1" },
							{ id: "mystery-model" },
						],
					}),
					{ status: 200 },
				);
			}
			if (url === "https://models.dev/api.json")
				return new Response(JSON.stringify(CATALOG), { status: 200 });
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		try {
			const cleanup = await plugin.setup({
				options: { refreshMs: 0, ...overrides },
				provider: {
					transform: async (cb: (editor: { add(input: Registered): void }) => void) =>
						cb({ add: (input) => registered.push(input) }),
					reload: async () => {
						reloads.count++;
					},
				},
			} as never);
			return { registered, requests, reloads, cleanup: cleanup as unknown as () => void };
		} finally {
			globalThis.fetch = originalFetch;
		}
	}

	test("registers the provider with discovered, catalog-enriched models", async () => {
		const { registered, requests } = await setupWith({ apiKeyEnv: "CLIPROXY_API_KEY_TEST" });

		expect(registered).toHaveLength(1);
		const { info, models } = registered[0];
		expect(info.id).toBe("cliproxyapi");
		expect(info.activation).toBe("enabled");
		expect(info.package).toBe("@opencode/ai/providers/openai-compatible");
		expect((info.settings as Record<string, unknown>).baseURL).toBe("http://127.0.0.1:8317/v1");

		// Embeddings are filtered out; everything else lands with catalog limits.
		const ids = models.map((m) => m.id);
		expect(ids).toEqual(["claude-sonnet-5-5", "gpt-6.1-sol-high", "mystery-model"]);
		const sol = models.find((m) => m.id === "gpt-6.1-sol-high") as {
			limit: { context: number };
			name: string;
		};
		expect(sol.limit.context).toBe(500_000);
		expect(sol.name).toBe("GPT-6.1 Sol");
		// Unknown model keeps the default helper limits and id as display name.
		const mystery = models.find((m) => m.id === "mystery-model") as {
			limit: { context: number };
			name: string;
		};
		expect(mystery.limit.context).toBe(200_000);
		expect(mystery.name).toBe("mystery-model");

		// Discovery hit the proxy; the catalog came from models.dev.
		expect(requests.some((r) => r.url.endsWith("/v1/models"))).toBe(true);
		expect(requests.some((r) => r.url === "https://models.dev/api.json")).toBe(true);
	});

	test("sends the api key from the configured env var as a bearer token", async () => {
		process.env.CLIPROXY_API_KEY_TEST = "test-key-value";
		try {
			const { requests } = await setupWith({ apiKeyEnv: "CLIPROXY_API_KEY_TEST" });
			// The mock records through `new Headers(...)`, which lowercases names.
			const discovery = requests.find((r) => r.url.endsWith("/v1/models"));
			expect(discovery?.headers.authorization).toBe("Bearer test-key-value");
		} finally {
			delete process.env.CLIPROXY_API_KEY_TEST;
		}
	});

	test("options override the endpoint, provider id and fallbacks", async () => {
		const { registered, requests } = await setupWith({
			baseURL: "http://proxy.lan:9000/v1/",
			providerID: "cpa",
			fallbackContext: 99_000,
			apiKeyEnv: "",
		});
		expect(registered[0].info.id).toBe("cpa");
		expect((registered[0].info.settings as Record<string, unknown>).baseURL).toBe(
			"http://proxy.lan:9000/v1",
		);
		expect(requests[0].url).toBe("http://proxy.lan:9000/v1/models");
		expect("authorization" in requests[0].headers).toBe(false);
		const mystery = registered[0].models.find((m) => m.id === "mystery-model") as {
			limit: { context: number };
		};
		expect(mystery.limit.context).toBe(99_000);
	});

	test("republishes when the catalog arrives later, without an id change", async () => {
		const reloads = { count: 0 };
		let catalogCalls = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith("/models")) {
				return new Response(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }), { status: 200 });
			}
			if (url === "https://models.dev/api.json") {
				catalogCalls++;
				return new Response(JSON.stringify(catalogCalls === 1 ? {} : CATALOG), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		try {
			// catalogTtlMs: 0 forces a models.dev re-read on every poll, so the first
			// (empty) catalog can age out and the real one arrive.
			const cleanup = (await plugin.setup({
				options: { refreshMs: 10, catalogTtlMs: 0 },
				provider: {
					transform: async (cb: (editor: { add(input: never): void }) => void) =>
						cb({ add: () => {} }),
					reload: async () => {
						reloads.count++;
					},
				},
			} as never)) as unknown as (() => void) | undefined;

			// Condition-based wait: reload fires once the catalog feeds real limits.
			const deadline = Date.now() + 2000;
			while (reloads.count === 0 && Date.now() < deadline) await Bun.sleep(10);
			cleanup?.();
			expect(reloads.count).toBeGreaterThanOrEqual(1);
			expect(catalogCalls).toBeGreaterThanOrEqual(2);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
