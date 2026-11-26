import { describe, expect, test } from "bun:test";
import plugin from "../index.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildDiscovery,
	defaultAuthFiles,
	isChatModel,
	parseAvailability,
	parseCatalog,
	storedKey,
} from "../lib.ts";

/**
 * Trimmed capture from CLIProxyAPI 8.1.4 `GET /v1/models?client_version=1`
 * (same shape the pi cliproxyapi-models extension tests against).
 */
const CATALOG = {
	models: [
		{
			slug: "gemini-4-hydrogen-xhigh",
			display_name: "Gemini 4 Hydrogen",
			description: "Gemini 4 Hydrogen (XHigh)",
			context_window: 1_048_576,
			max_context_window: 1_048_576,
			max_tokens: 65_536,
			input_modalities: ["text", "image"],
			supported_reasoning_levels: [
				{ effort: "low" },
				{ effort: "medium" },
				{ effort: "high" },
				{ effort: "XHigh" },
			],
		},
	],
};

describe("parseAvailability", () => {
	test("keeps ids, deduplicates and sorts", () => {
		expect(parseAvailability({ data: [{ id: "b" }, { id: "a" }, { id: "b" }] })).toEqual([
			"a",
			"b",
		]);
	});

	test("rejects payloads without a data array or usable ids", () => {
		expect(() => parseAvailability({ models: [] })).toThrow(/must contain a "data" array/);
		expect(() => parseAvailability({ data: [{ object: "model" }] })).toThrow(/without a usable id/);
		expect(() => parseAvailability({ data: [{ id: "   " }] })).toThrow(/without a usable id/);
	});
});

describe("isChatModel", () => {
	test("keeps chat models and drops non-chat channels", () => {
		expect(isChatModel("claude-sonnet-5-5")).toBe(true);
		expect(isChatModel("gpt-6.1-sol-high")).toBe(true);
		expect(isChatModel("text-embedding-3-large")).toBe(false);
		expect(isChatModel("gpt-image-1")).toBe(false);
		expect(isChatModel("veo-3")).toBe(false);
	});
});

describe("parseCatalog", () => {
	test("reads slug, limits, modalities and reasoning efforts", () => {
		const entry = parseCatalog(CATALOG).get("gemini-4-hydrogen-xhigh");
		expect(entry).toBeDefined();
		expect(entry?.contextWindow).toBe(1_048_576);
		expect(entry?.maxTokens).toBe(65_536);
		expect(entry?.input).toEqual(["text", "image"]);
		// Efforts are lowercased and deduplicated.
		expect(entry?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
		// The description carries the thinking variant, which wins as display name.
		expect(entry?.name).toBe("Gemini 4 Hydrogen (XHigh)");
	});

	test("accepts id-keyed entries, first entry wins, drops incomplete ones", () => {
		const catalog = parseCatalog({
			models: [
				{ id: "plain", display_name: "Plain", context_window: 200_000, max_tokens: 8_192 },
				{ id: "plain", display_name: "Second", context_window: 1, max_tokens: 1 },
				{ slug: "no-limits", display_name: "No limits" },
				{ slug: "no-max-tokens", context_window: 1_000 },
			],
		});
		expect([...catalog.keys()]).toEqual(["plain"]);
		expect(catalog.get("plain")?.name).toBe("Plain");
		expect(catalog.get("plain")?.efforts).toEqual([]);
		// Missing input_modalities degrade to text-only.
		expect(catalog.get("plain")?.input).toEqual(["text"]);
	});

	test("rejects payloads without a models array", () => {
		expect(() => parseCatalog({ data: [] })).toThrow(/must contain a "models" array/);
	});
});

describe("buildDiscovery", () => {
	test("registers only catalogued ids and reports the rest", () => {
		const catalog = parseCatalog(CATALOG);
		const { missing } = buildDiscovery(["gemini-4-hydrogen-xhigh", "unknown-model"], catalog);
		expect(missing).toEqual(["unknown-model"]);
	});
});

describe("stored keys", () => {
	test("looks in OpenCode's auth store, then Pi's agent dir, then Pi's default", () => {
		expect(defaultAuthFiles({}, "/h")).toEqual([
			"/h/.local/share/opencode/auth.json",
			"/h/.pi/agent/auth.json",
		]);
		expect(
			defaultAuthFiles({ XDG_DATA_HOME: "/data", PI_CODING_AGENT_DIR: "~/.pi/agent-bb/" }, "/h"),
		).toEqual(["/data/opencode/auth.json", "/h/.pi/agent-bb/auth.json", "/h/.pi/agent/auth.json"]);
		// The same directory twice is read once.
		expect(defaultAuthFiles({ PI_CODING_AGENT_DIR: "/h/.pi/agent" }, "/h")).toHaveLength(2);
	});

	test("reads the provider's key and ignores anything else", () => {
		expect(storedKey({ cliproxyapi: { type: "api", key: " k " } }, "cliproxyapi")).toBe("k");
		expect(storedKey({ other: { type: "api", key: "k" } }, "cliproxyapi")).toBeUndefined();
		expect(
			storedKey({ cliproxyapi: { type: "oauth", access: "a" } }, "cliproxyapi"),
		).toBeUndefined();
		expect(storedKey({ cliproxyapi: { key: "" } }, "cliproxyapi")).toBeUndefined();
		expect(storedKey(["k"], "cliproxyapi")).toBeUndefined();
		expect(storedKey(null, "cliproxyapi")).toBeUndefined();
	});
});

describe("plugin setup", () => {
	interface Registered {
		info: Record<string, unknown>;
		models: Array<Record<string, unknown>>;
	}

	const CHAT_CATALOG = {
		models: [
			{
				slug: "claude-sonnet-5-5",
				display_name: "Claude Sonnet 5.5",
				context_window: 200_000,
				max_tokens: 64_000,
				input_modalities: ["text", "image"],
				supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
			},
			{
				slug: "gpt-6.1-sol-high",
				display_name: "GPT-6.1 Sol",
				description: "GPT-6.1 Sol (High)",
				context_window: 500_000,
				max_tokens: 128_000,
				input_modalities: ["text"],
				supported_reasoning_levels: [{ effort: "xhigh" }],
			},
		],
	};

	const AVAILABILITY_IDS = [
		"claude-sonnet-5-5",
		"gpt-6.1-sol-high",
		"text-embedding-3-large",
		"mystery-model",
	];

	async function setupWith(
		overrides: Record<string, unknown> = {},
		catalogSequence: unknown[] = [CHAT_CATALOG],
	) {
		const registered: Registered[] = [];
		const reloads = { count: 0 };
		const requests: Array<{ url: string; headers: Record<string, string> }> = [];
		let catalogCalls = 0;
		let transformCb: ((editor: { add(input: Registered): void }) => void) | undefined;
		const editor = { add: (input: Registered) => registered.push(input) };

		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const headers = Object.fromEntries(new Headers(init?.headers).entries()) as Record<
				string,
				string
			>;
			requests.push({ url, headers });
			if (url.endsWith("/models")) {
				return new Response(JSON.stringify({ data: AVAILABILITY_IDS.map((id) => ({ id })) }), {
					status: 200,
				});
			}
			if (url.includes("client_version=1")) {
				const payload = catalogSequence[Math.min(catalogCalls, catalogSequence.length - 1)];
				catalogCalls++;
				return new Response(JSON.stringify(payload), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		try {
			const cleanup = (await plugin.setup({
				// No auth files unless a test passes its own: never read the machine's real ones.
				options: { refreshMs: 0, authFiles: [], ...overrides },
				provider: {
					transform: async (cb: (editor: { add(input: Registered): void }) => void) => {
						// Reload replays the active transforms against mutated state; the
						// fake mirrors that so post-reload inventory is observable.
						transformCb = cb;
						cb(editor);
					},
					reload: async () => {
						reloads.count++;
						transformCb?.(editor);
					},
				},
			} as never)) as (() => void) | undefined;
			// The refresh interval outlives setup; `done` must run in every test's
			// finally, and only then release the fetch mock.
			return {
				registered,
				requests,
				reloads,
				catalogCalls,
				done: async () => {
					cleanup?.();
					globalThis.fetch = originalFetch;
				},
			};
		} catch (error) {
			globalThis.fetch = originalFetch;
			throw error;
		}
	}

	test("registers only models the extended catalog describes, with authoritative values", async () => {
		process.env.CLIPROXY_API_KEY_TEST = "test-key-value";
		const setup = await setupWith({ apiKeyEnv: "CLIPROXY_API_KEY_TEST" });
		try {
			const { registered, requests } = setup;

			expect(registered).toHaveLength(1);
			const { info, models } = registered[0];
			expect(info.id).toBe("cliproxyapi");
			expect(info.activation).toBe("enabled");
			expect(info.package).toBe("@opencode/ai/providers/openai-compatible");
			expect((info.settings as Record<string, unknown>).baseURL).toBe("http://127.0.0.1:8317/v1");

			// No guessing: the embeddings channel is non-chat, mystery-model has no
			// catalog entry — both stay unregistered.
			const ids = models.map((m) => m.id);
			expect(ids).toEqual(["claude-sonnet-5-5", "gpt-6.1-sol-high"]);

			const claude = models[0] as {
				name: string;
				limit: { context: number; output: number };
				capabilities: { input: string[] };
				variants: Array<{ id: string; body: Record<string, string> }>;
			};
			expect(claude.name).toBe("Claude Sonnet 5.5");
			expect(claude.limit).toEqual({ context: 200_000, output: 64_000 });
			expect(claude.capabilities.input).toEqual(["text", "image"]);
			// Advertised reasoning efforts become request-body variants.
			expect(claude.variants).toEqual([
				{ id: "low", body: { reasoning_effort: "low" } },
				{ id: "high", body: { reasoning_effort: "high" } },
			]);

			const sol = models[1] as { name: string; limit: { context: number }; variants: unknown[] };
			expect(sol.name).toBe("GPT-6.1 Sol (High)");
			expect(sol.limit.context).toBe(500_000);
			expect(sol.variants).toHaveLength(1);

			// Both endpoints were hit, both authenticated.
			const discovery = requests.filter((r) => r.url.startsWith("http://127.0.0.1:8317/v1/models"));
			expect(discovery).toHaveLength(2);
			expect(discovery[0].url.endsWith("/v1/models")).toBe(true);
			expect(discovery[1].url.endsWith("/v1/models?client_version=1")).toBe(true);
			expect(discovery[0].headers.authorization).toBe("Bearer test-key-value");
			expect(discovery[1].headers.authorization).toBe("Bearer test-key-value");
		} finally {
			await setup.done();
			delete process.env.CLIPROXY_API_KEY_TEST;
		}
	});

	test("resolves the key from the first set env var", async () => {
		process.env.CLIPROXY_API_KEY_TEST = "second-value";
		process.env.CLI_PROXY_API_KEY_TEST = "first-value";
		const setup = await setupWith({
			apiKeyEnv: ["CLI_PROXY_API_KEY_TEST", "CLIPROXY_API_KEY_TEST"],
		});
		try {
			const { requests } = setup;
			const discovery = requests.find((r) => r.url.endsWith("/v1/models"));
			// CLI_PROXY_API_KEY_TEST wins: it is listed first (pi parity) and is set.
			expect(discovery?.headers.authorization).toBe("Bearer first-value");
		} finally {
			await setup.done();
			delete process.env.CLIPROXY_API_KEY_TEST;
			delete process.env.CLI_PROXY_API_KEY_TEST;
		}
	});

	test("falls back to the first auth file that stores a key when no env var is set", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cliproxy-auth-"));
		const empty = join(dir, "opencode.json");
		const pi = join(dir, "pi.json");
		writeFileSync(empty, JSON.stringify({ other: { type: "api", key: "nope" } }));
		writeFileSync(pi, JSON.stringify({ cliproxyapi: { type: "api", key: "stored-value" } }));
		const setup = await setupWith({
			apiKeyEnv: "CLI_PROXY_API_KEY_UNSET_TEST",
			authFiles: [join(dir, "missing.json"), empty, pi],
		});
		try {
			const discovery = setup.requests.filter((r) => r.url.includes("/v1/models"));
			expect(discovery).toHaveLength(2);
			for (const request of discovery)
				expect(request.headers.authorization).toBe("Bearer stored-value");
			const settings = setup.registered[0].info.settings as Record<string, unknown>;
			expect(settings.apiKey).toBe("stored-value");
		} finally {
			await setup.done();
		}
	});

	test("prefers a set env var over a stored key", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cliproxy-auth-"));
		const pi = join(dir, "pi.json");
		writeFileSync(pi, JSON.stringify({ cliproxyapi: { type: "api", key: "stored-value" } }));
		process.env.CLI_PROXY_API_KEY_TEST = "env-value";
		const setup = await setupWith({ apiKeyEnv: "CLI_PROXY_API_KEY_TEST", authFiles: [pi] });
		try {
			const discovery = setup.requests.find((r) => r.url.endsWith("/v1/models"));
			expect(discovery?.headers.authorization).toBe("Bearer env-value");
		} finally {
			await setup.done();
			delete process.env.CLI_PROXY_API_KEY_TEST;
		}
	});

	test("options override the endpoint and provider id", async () => {
		const setup = await setupWith({
			baseURL: "http://proxy.lan:9000/v1/",
			providerID: "cpa",
			apiKeyEnv: "",
		});
		try {
			const { registered, requests } = setup;
			expect(registered[0].info.id).toBe("cpa");
			expect((registered[0].info.settings as Record<string, unknown>).baseURL).toBe(
				"http://proxy.lan:9000/v1",
			);
			expect(requests[0].url).toBe("http://proxy.lan:9000/v1/models");
			expect("authorization" in requests[0].headers).toBe(false);
		} finally {
			await setup.done();
		}
	});

	test("registers nothing without catalog metadata, then republishes when it arrives", async () => {
		const setup = await setupWith({ refreshMs: 10 }, [{ models: [] }, CHAT_CATALOG]);
		try {
			const { registered, reloads } = setup;

			// Strict discovery: no catalog metadata means zero models, not guessed ones.
			expect(registered[0].models).toEqual([]);

			// Condition-based wait: the second poll re-enriches and republishes.
			const deadline = Date.now() + 2000;
			while (reloads.count === 0 && Date.now() < deadline) await Bun.sleep(10);
			expect(reloads.count).toBeGreaterThanOrEqual(1);
			const republished = registered[registered.length - 1];
			expect(republished.models.map((m) => m.id)).toEqual([
				"claude-sonnet-5-5",
				"gpt-6.1-sol-high",
			]);
		} finally {
			await setup.done();
		}
	});
});
