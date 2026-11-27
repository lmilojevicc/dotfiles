/**
 * The OpenCode wiring: tool registration, options, and the no-auth error path.
 * Uses a fake plugin context. Runs under `bun test` (Bun maps node:test to its
 * runner) and under `node --test` alike; assertions use node:assert/strict.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { SEARCH_TOOL } from "../index.ts";

const cleanups: Array<() => void> = [];
beforeEach(() => {
	// Point the credential store at a path that never exists, so tests never read
	// the user's real credentials and never write to them.
	const root = mkdtempSync(join(tmpdir(), "opencode-antigravity-search-"));
	process.env.ANTIGRAVITY_SEARCH_AUTH_FILE = join(root, "auth.json");
	cleanups.push(() => {
		delete process.env.ANTIGRAVITY_SEARCH_AUTH_FILE;
		rmSync(root, { recursive: true, force: true });
	});
});
after(() => {
	for (const cleanup of cleanups) cleanup();
});

async function load(options: Record<string, unknown> = {}) {
	const tools = new Map<string, any>();
	const ctx = {
		options,
		location: { directory: tmpdir() },
		tool: {
			transform: async (fn: (editor: any) => void) =>
				fn({ add: (tool: any) => tools.set(tool.name, tool) }),
		},
	};
	const cleanup = await plugin.setup(ctx);
	return { tools, cleanup };
}

test("registers google_search as a native tool", async () => {
	const { tools } = await load();
	assert.deepEqual([...tools.keys()], [SEARCH_TOOL]);
	const tool = tools.get(SEARCH_TOOL);
	assert.match(tool.description, /Antigravity Grounding/);
	assert.deepEqual(tool.input.required, ["query"]);
	assert.equal(tool.input.properties.urls.type, "array");
});

test("enabled: false registers nothing", async () => {
	const { tools } = await load({ enabled: false });
	assert.equal(tools.size, 0);
});

test("execute without credentials points at the login script, not Pi state", async () => {
	const { tools } = await load();
	const tool = tools.get(SEARCH_TOOL);
	await assert.rejects(
		() =>
			tool.execute(
				{ query: "node event loop" },
				{ sessionID: "s", agent: "a", messageID: "m", id: "c" },
			),
		(error: Error) => {
			assert.match(error.message, /login\.mjs/);
			assert.doesNotMatch(error.message, /\.pi/);
			return true;
		},
	);
});

test("execute without a query fails before any credential lookup", async () => {
	const { tools } = await load();
	const tool = tools.get(SEARCH_TOOL);
	await assert.rejects(
		() => tool.execute({}, { sessionID: "s", agent: "a", messageID: "m", id: "c" }),
		{ message: "Search query is required." },
	);
});
