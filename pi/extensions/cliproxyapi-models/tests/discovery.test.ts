import assert from "node:assert/strict";
import test from "node:test";
import {
	buildModelConfigs,
	discoverModels,
	parseAvailability,
	parseCatalog,
	thinkingLevelMap,
} from "../discovery.ts";

/** Trimmed capture from CLIProxyAPI 8.1.4 `GET /v1/models?client_version=1`. */
const CATALOG = {
	models: [
		{
			slug: "gemini-4-hydrogen-xhigh",
			display_name: "Gemini 4 Hydrogen",
			description: "Gemini 4 Hydrogen (XHigh)",
			context_window: 1048576,
			max_context_window: 1048576,
			max_tokens: 65536,
			input_modalities: ["text", "image"],
			supported_reasoning_levels: [
				{ effort: "low" },
				{ effort: "medium" },
				{ effort: "high" },
				{ effort: "xhigh" },
			],
		},
	],
};

const AVAILABILITY = {
	object: "list",
	data: [{ id: "gemini-4-hydrogen-xhigh", object: "model", owned_by: "antigravity" }],
};

test("parseAvailability keeps ids, deduplicates and sorts", () => {
	assert.deepEqual(parseAvailability({ data: [{ id: "b" }, { id: "a" }, { id: "b" }] }), [
		"a",
		"b",
	]);
});

test("parseAvailability rejects payloads without a data array", () => {
	assert.throws(() => parseAvailability({ models: [] }), /must contain a "data" array/);
	assert.throws(() => parseAvailability([{ id: "a" }]), /must contain a "data" array/);
});

test("parseAvailability rejects entries without a usable id", () => {
	assert.throws(() => parseAvailability({ data: [{ object: "model" }] }), /without a usable id/);
	assert.throws(() => parseAvailability({ data: [{ id: "   " }] }), /without a usable id/);
});

test("parseCatalog reads slug, limits, modalities and reasoning efforts", () => {
	const entry = parseCatalog(CATALOG).get("gemini-4-hydrogen-xhigh");
	assert.ok(entry);
	assert.equal(entry.contextWindow, 1048576);
	assert.equal(entry.maxTokens, 65536);
	assert.deepEqual(entry.input, ["text", "image"]);
	assert.deepEqual(entry.efforts, ["low", "medium", "high", "xhigh"]);
	assert.equal(entry.name, "Gemini 4 Hydrogen (XHigh)");
});

test("parseCatalog accepts id-keyed entries and drops incomplete ones", () => {
	const catalog = parseCatalog({
		models: [
			{ id: "plain", display_name: "Plain", context_window: 200000, max_tokens: 8192 },
			{ slug: "no-limits", display_name: "No limits" },
			{ slug: "no-max-tokens", context_window: 1000 },
		],
	});
	assert.deepEqual([...catalog.keys()], ["plain"]);
	assert.equal(catalog.get("plain")?.name, "Plain");
	assert.deepEqual(catalog.get("plain")?.efforts, []);
});

test("parseCatalog rejects payloads without a models array", () => {
	assert.throws(() => parseCatalog({ data: [] }), /must contain a "models" array/);
});

test("buildModelConfigs registers only catalogued ids and reports the rest", () => {
	const catalog = parseCatalog(CATALOG);
	const { models, missing } = buildModelConfigs(
		["gemini-4-hydrogen-xhigh", "unknown-model"],
		catalog,
	);
	assert.deepEqual(
		models.map((model) => model.id),
		["gemini-4-hydrogen-xhigh"],
	);
	assert.deepEqual(missing, ["unknown-model"]);

	const [model] = models;
	assert.equal(model.name, "Gemini 4 Hydrogen (XHigh)");
	assert.equal(model.reasoning, true);
	assert.equal(model.contextWindow, 1048576);
	assert.equal(model.maxTokens, 65536);
	assert.deepEqual(model.input, ["text", "image"]);
	assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.deepEqual(model.thinkingLevelMap, {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: null,
	});
});

test("buildModelConfigs omits the thinking map without advertised efforts", () => {
	const catalog = parseCatalog({
		models: [{ slug: "plain", display_name: "Plain", context_window: 200000, max_tokens: 8192 }],
	});
	const [model] = buildModelConfigs(["plain"], catalog).models;
	assert.equal(model.reasoning, false);
	assert.equal(model.thinkingLevelMap, undefined);
	assert.deepEqual(model.input, ["text"]);
});

test("thinkingLevelMap publishes only advertised levels", () => {
	assert.deepEqual(thinkingLevelMap(["off", "high", "max"]), {
		off: "off",
		minimal: null,
		low: null,
		medium: null,
		high: "high",
		xhigh: null,
		max: "max",
	});
});

function stubFetch(routes: Record<string, unknown>): {
	fetchImpl: typeof fetch;
	calls: Array<{ url: string; authorization: string | undefined }>;
} {
	const calls: Array<{ url: string; authorization: string | undefined }> = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const headers = (init?.headers ?? {}) as Record<string, string>;
		calls.push({ url, authorization: headers.Authorization });
		const body = routes[url];
		if (body === undefined) return new Response("not found", { status: 404 });
		return new Response(JSON.stringify(body), { status: 200 });
	}) as typeof fetch;
	return { fetchImpl, calls };
}

test("discoverModels reads availability and the extended catalog", async () => {
	const { fetchImpl, calls } = stubFetch({
		"http://127.0.0.1:8317/v1/models": AVAILABILITY,
		"http://127.0.0.1:8317/v1/models?client_version=1": CATALOG,
	});
	const result = await discoverModels({
		baseUrl: "http://127.0.0.1:8317/v1/",
		apiKey: "test-key",
		fetchImpl,
	});
	assert.deepEqual(calls.map((call) => call.url).sort(), [
		"http://127.0.0.1:8317/v1/models",
		"http://127.0.0.1:8317/v1/models?client_version=1",
	]);
	for (const call of calls) assert.equal(call.authorization, "Bearer test-key");
	assert.deepEqual(
		result.models.map((model) => model.id),
		["gemini-4-hydrogen-xhigh"],
	);
	assert.deepEqual(result.missing, []);
});

test("discoverModels reports advertised ids the catalog cannot describe", async () => {
	const { fetchImpl } = stubFetch({
		"http://127.0.0.1:8317/v1/models": AVAILABILITY,
		"http://127.0.0.1:8317/v1/models?client_version=1": { models: [] },
	});
	const result = await discoverModels({ baseUrl: "http://127.0.0.1:8317/v1", fetchImpl });
	assert.deepEqual(result.models, []);
	assert.deepEqual(result.missing, ["gemini-4-hydrogen-xhigh"]);
});

test("discoverModels fails loudly when the catalog endpoint is unavailable", async () => {
	const { fetchImpl } = stubFetch({
		"http://127.0.0.1:8317/v1/models": AVAILABILITY,
	});
	await assert.rejects(
		discoverModels({ baseUrl: "http://127.0.0.1:8317/v1", fetchImpl }),
		/HTTP 404 for http:\/\/127\.0\.0\.1:8317\/v1\/models\?client_version=1/,
	);
});
