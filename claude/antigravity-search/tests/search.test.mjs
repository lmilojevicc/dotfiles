/**
 * Offline tests for the ported search engine. Run: `npm test`-less — `node --test tests/`.
 * No network calls to the search endpoint; the real-API paths need credentials.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
	buildSearchRequest,
	executeAntigravitySearch,
	formatSearchResult,
	isPrivateAddress,
	parseSearchResponse,
	redactSecrets,
} from "../lib/search.mjs";

// Parse + format with citations; enrichment is off so the suite stays offline.
process.env.ANTIGRAVITY_NO_SOURCE_ENRICH = "1";

test("buildSearchRequest: envelope, tools, and thinking budget rules", () => {
	const req = buildSearchRequest(
		{
			query: "node js event loop",
			instruction: "focus docs",
			urls: ["https://nodejs.org"],
			thinking: true,
		},
		"gemini-3.5-flash-lite",
		"proj-123",
	);
	assert.equal(req.project, "proj-123");
	assert.equal(req.requestType, "agent");
	assert.equal(req.userAgent, "antigravity");
	assert.deepEqual(req.request.tools, [{ googleSearch: {} }, { urlContext: {} }]);
	assert.equal(req.request.generationConfig.thinkingConfig.thinkingBudget, 4096);
	assert.match(req.requestId, /^agent\//);

	// Lite model without opt-in planning leaves the budget unset (upstream #84).
	const lite = buildSearchRequest({ query: "q" }, "gemini-3.5-flash-lite", "p");
	assert.deepEqual(lite.request.generationConfig, {});
});

test("parseSearchResponse + formatSearchResult: citations, sources, queries", () => {
	const fixture = {
		response: {
			candidates: [
				{
					content: {
						parts: [
							{
								text: "Node uses libuv.\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n### Heading\n\nEpilogue.",
							},
						],
					},
					groundingMetadata: {
						webSearchQueries: ["node libuv"],
						groundingChunks: [
							{
								web: {
									uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbC",
									title: "nodejs.org",
								},
							},
							{ web: { uri: "https://example.com/docs", title: "Example Docs Page" } },
						],
						groundingSupports: [
							{
								segment: { text: "Node uses libuv.", startIndex: 0, endIndex: 16, partIndex: 0 },
								groundingChunkIndices: [0, 1],
							},
						],
					},
				},
			],
		},
	};

	const parsed = parseSearchResponse(fixture);
	assert.match(parsed.text, /^Node uses libuv\./);
	assert.equal(parsed.sources.length, 2);
	assert.deepEqual(parsed.queries, ["node libuv"]);

	const formatted = formatSearchResult(parsed);
	assert.ok(formatted.includes("[1] [nodejs.org]("), formatted);
	assert.ok(formatted.includes("[2]"), formatted);
	assert.ok(formatted.includes("### Sources"), formatted);
	// A citation marker must never be appended after a table separator (phantom column).
	assert.ok(!formatted.includes("| --- | --- | ["), formatted);
	assert.ok(formatted.includes("Epilogue."));
});

test("citation offsets are UTF-8 bytes, not JS character indices", () => {
	// "café " is 5 chars / 6 bytes, so the byte offsets 6..16 point at "test token".
	const fixture = {
		response: {
			candidates: [
				{
					content: { parts: [{ text: "caf\u00e9 test token" }] },
					groundingMetadata: {
						groundingChunks: [{ web: { uri: "https://example.com/x", title: "X" } }],
						groundingSupports: [
							{
								segment: { text: "test token", startIndex: 6, endIndex: 16, partIndex: 0 },
								groundingChunkIndices: [0],
							},
						],
					},
				},
			],
		},
	};
	const formatted = formatSearchResult(parseSearchResponse(fixture));
	assert.ok(formatted.includes("[1]"), formatted);
	// If offsets were misread as character indices, the marker would land mid-"café".
	assert.match(formatted, /caf\u00e9 test token \[1\]/);
});

test("isPrivateAddress blocks loopback, link-local, metadata, ULA; allows public", () => {
	for (const blocked of [
		"127.0.0.1",
		"169.254.169.254",
		"::1",
		"[::1]",
		"fe80::1",
		"10.0.0.1",
		"::ffff:127.0.0.1",
	]) {
		assert.equal(isPrivateAddress(blocked), true, blocked);
	}
	for (const allowed of ["8.8.8.8", "2606:4700::1111"]) {
		assert.equal(isPrivateAddress(allowed), false, allowed);
	}
});

test("redactSecrets hides token shapes in error text", () => {
	const out = redactSecrets("boom ya29.AQXsupersecret 1//0refreshsecret 4/0Aauthcodesecret done");
	assert.ok(!out.includes("AQXsupersecret"), out);
	assert.ok(!out.includes("refreshsecret"), out);
	assert.ok(!out.includes("authcodesecret"), out);
});

test("executeAntigravitySearch fails fast on bad credentials", async () => {
	await assert.rejects(
		() =>
			executeAntigravitySearch({
				credentials: { token: "bad", projectId: "p" },
				query: "q",
				signal: AbortSignal.timeout(8000),
			}),
		(error) => /failed|unauthorized|permission|invalid/i.test(error.message),
	);
});
