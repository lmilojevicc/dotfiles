/**
 * The `code` tool's own path: registration, the nested bridge it builds, the
 * per-session store and the result text — driven through a fake plugin context,
 * so no OpenCode process and no model are involved.
 *
 * The fake context mirrors the parts of `@opencode/plugin` 2.4.2 that the plugin
 * uses (`tool.list/transform/hook`, `agent.list`, `storage`) and plays the
 * role of `opencode-secrets` by publishing the same bridge on `globalThis`.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import plugin from "../index.ts";
import { CODE_TOOL, INLINE_BUDGET_CHARS } from "../code.ts";

const SECRETS_SYMBOL = Symbol.for("opencode-secrets.bridge/v1");
const TOKEN = "real-token-value";

interface AddedTool {
	name: string;
	description: string;
	options?: { codemode?: unknown };
	input: unknown;
	execute: (input: unknown, context: unknown) => Promise<{ content?: string; metadata?: unknown }>;
}

interface FakeOptions {
	/** Extra registered tools beside the defaults (`read`, `grep`, `code`, `workflow`). */
	tools?: {
		id: string;
		name: string;
		description?: string;
		input?: unknown;
		execute?: AddedTool["execute"];
	}[];
	/** Publish the secrets bridge (default true). */
	secrets?: boolean;
	/** Fail every `storage.set`, to exercise the store-save failure path. */
	brokenStore?: boolean;
	/** `ctx.agent.list()` throws, as it can before OpenCode has loaded the agent config. */
	agentListFails?: boolean;
	/** `ctx.agent.list()` has no agent with this id (default: `build` is listed). */
	agentListMissing?: boolean;
	/** Plugin options. */
	options?: Record<string, unknown>;
	/** Every listed agent's permission rules (default: one `build` agent with no rules). */
	agentPermissions?: unknown[];
}

function fakeContext(config: FakeOptions = {}) {
	const registered = [
		{
			id: "read",
			name: "read",
			description: "Read a file from disk.\nSecond line is not part of the description budget.",
			input: {
				type: "object",
				properties: { path: { type: "string" }, offset: { type: "number" } },
				required: ["path"],
			},
			execute: async (input: unknown) => ({
				content: `contents of ${(input as { path: string }).path}`,
				metadata: { lines: 2 },
			}),
		},
		{
			id: "grep",
			name: "grep",
			description: "Search file contents.",
			input: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
			execute: async (input: unknown) => ({
				content: `match for ${(input as { pattern: string }).pattern}`,
			}),
		},
		{
			id: "shell",
			name: "shell",
			description: "Run a shell command.",
			input: { type: "object", properties: { command: { type: "string" } } },
			execute: async () => {
				throw new Error(`Permission denied: ${TOKEN}`);
			},
		},
		{
			id: CODE_TOOL,
			name: CODE_TOOL,
			description: "This tool.",
			input: {},
			execute: async () => ({}),
		},
		{
			id: "workflow",
			name: "workflow",
			description: "Workflows.",
			input: {},
			execute: async () => ({}),
		},
		...(config.tools ?? []).map((tool) => ({ description: "", input: {}, ...tool })),
	];
	const storage = new Map<string, unknown>();
	let added: AddedTool | undefined;
	const changes: string[] = [];
	const ctx = {
		options: { debug: false, maxCalls: 10, ...config.options },
		agent: {
			list: async () => {
				if (config.agentListFails) throw new Error("agent list unavailable");
				const agents = config.agentListMissing
					? []
					: [{ id: "build", permissions: config.agentPermissions ?? [] }];
				return { data: agents };
			},
		},
		tool: {
			list: async () => registered,
			transform: async (
				fn: (editor: {
					add: (tool: AddedTool) => void;
					list: () => readonly AddedTool[];
					update: (id: string, update: (tool: AddedTool) => void) => void;
				}) => void,
			) => {
				fn({
					add: (tool) => {
						added = tool;
						changes.push(`add:${tool.name}`);
					},
					list: () => (added === undefined ? [] : [added]),
					update: (id, update) => {
						if (added === undefined || id !== added.name) return;
						update(added);
						changes.push(`update:${id}`);
					},
				});
			},
			hook: async () => {},
		},
		storage: {
			get: async (key: string) => storage.get(key),
			set: async (key: string, value: unknown) => {
				if (config.brokenStore) throw new Error("storage unavailable");
				storage.set(key, JSON.parse(JSON.stringify(value)));
			},
			remove: async (key: string) => void storage.delete(key),
			scan: async () => ({ entries: [] }),
		},
	};
	return {
		ctx,
		storage,
		changes,
		tool: () => added,
		/** Registers a tool after setup, like a plugin that loads later or an MCP server. */
		register: (tool: {
			id: string;
			name: string;
			description?: string;
			input?: unknown;
			options?: { namespace?: unknown };
			execute?: AddedTool["execute"];
		}) => {
			registered.push({ description: "", input: {}, ...tool });
		},
	};
}

const call = (sessionID = "ses_1") => ({
	sessionID,
	agent: "build",
	messageID: "msg_1",
	id: "call_parent",
	signal: new AbortController().signal,
	progress: async () => {},
});

beforeEach(() => {
	// The bridge is published once per process by opencode-secrets; the fake stands in for it.
	Object.defineProperty(globalThis, SECRETS_SYMBOL, {
		value: {
			restoreInput: (tool: string, input: unknown) =>
				JSON.parse(JSON.stringify(input).replaceAll("@token@", TOKEN)),
			scrubValue: (value: unknown) =>
				JSON.parse(JSON.stringify(value).replaceAll(TOKEN, "@token@")),
		},
		configurable: true,
		enumerable: false,
		writable: false,
	});
});

afterAll(() => {
	Reflect.deleteProperty(globalThis, SECRETS_SYMBOL);
});

/** The error a failing call throws; fails the test when the call resolves instead. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
	const error = await promise.then(
		() => undefined,
		(cause: unknown) => cause,
	);
	if (error === undefined) throw new Error("expected the call to fail, but it resolved");
	return error as Error;
}

async function setup(config: FakeOptions = {}) {
	const fake = fakeContext(config);
	await plugin.setup(fake.ctx as never);
	const tool = fake.tool();
	if (tool === undefined) throw new Error("the plugin registered no tool");
	return { ...fake, tool };
}

describe("registration", () => {
	test("registers `code` as a direct tool with a budgeted description", async () => {
		const { tool } = await setup();
		expect(tool.name).toBe(CODE_TOOL);
		expect(tool.options).toEqual({ codemode: false });
		expect(tool.description.length).toBeLessThanOrEqual(INLINE_BUDGET_CHARS);
		expect(tool.description).toContain("Run JavaScript that calls other tools.");
		expect(tool.description).toContain("read(args: { path: string; offset?: number })");
		expect(tool.description).toContain("grep(args: { pattern: string })");
		// Never listed, so a script cannot start scripts or a workflow.
		expect(tool.description).not.toMatch(/\bworkflow\(args:/);
		expect(tool.description).not.toMatch(/\bcode\(args:/);
		// Only the first line of a tool description is kept.
		expect(tool.description).not.toContain("Second line");
	});

	test("documents a tool under the name the model sees, and scripts can call it", async () => {
		const { tool } = await setup({
			tools: [
				{
					id: "pi-web-access_web_search",
					name: "web_search",
					description: "Search the web.",
					input: { type: "object", properties: { query: { type: "string" } } },
					execute: async () => ({ content: "results" }),
				},
			],
		});
		// The id is what OpenCode shows the model; the raw name would read differently in its tool list.
		expect(tool.description).toContain('"pi-web-access_web_search"(args: { query?: string })');
		expect(tool.description).not.toContain("web_search(args:");
		const result = await tool.execute(
			{ code: 'return (await tools["pi-web-access_web_search"]({ query: "x" })).text;' },
			call(),
		);
		expect(result.content).toContain("results");
	});

	test("rebuilds its description once on the first call, without tools no agent may call", async () => {
		const { tool, changes, register } = await setup({
			agentPermissions: [{ action: "shell", resource: "*", effect: "deny" }],
		});
		// Setup ran before the later tool existed and before OpenCode merged agent rules.
		register({
			id: "ffgrep",
			name: "ffgrep",
			description: "Grep with ripgrep-all.",
			input: { type: "object", properties: { pattern: { type: "string" } } },
			execute: async () => ({ content: "matches" }),
		});
		// A namespace member registered later (browser action, MCP tool) sorts after the plain tool.
		register({
			id: "browser_navigate",
			name: "navigate",
			description: "Navigate a tab.",
			options: { namespace: "browser" },
			execute: async () => ({ content: "navigated" }),
		});
		expect(tool.description).toContain("read(args:");
		expect(tool.description).toContain("shell(args:");
		expect(tool.description).not.toContain("ffgrep(args:");
		await tool.execute({ code: 'return "once";' }, call());
		expect(changes).toEqual(["add:code", "update:code"]);
		expect(tool.description).toContain("read(args:");
		expect(tool.description).toContain("ffgrep(args:");
		expect(tool.description).not.toMatch(/\bshell\(args:/);
		// The tools the model already knew at setup keep their place ahead of the late arrivals, and a
		// plain late tool comes before a namespace member.
		expect(tool.description.indexOf("read(args:")).toBeLessThan(
			tool.description.indexOf("ffgrep(args:"),
		);
		expect(tool.description.indexOf("ffgrep(args:")).toBeLessThan(
			tool.description.indexOf("browser_navigate(args:"),
		);
		// Only once per process: a second call does not re-register.
		await tool.execute({ code: 'return "twice";' }, call());
		expect(changes).toEqual(["add:code", "update:code"]);
	});

	test("enabled: false registers nothing", async () => {
		const fake = fakeContext();
		await plugin.setup({ ...fake.ctx, options: { enabled: false } } as never);
		expect(fake.tool()).toBeUndefined();
	});
});

describe("execute", () => {
	test("runs a script that reads two files and greps, and returns the script's output only", async () => {
		const { tool } = await setup();
		const result = await tool.execute(
			{
				code: [
					"const [a, b, g] = await Promise.all([",
					'  tools.read({ path: "a.txt" }),',
					'  tools.read({ path: "b.txt" }),',
					'  tools.grep({ pattern: "hello" }),',
					"]);",
					'console.log("done");',
					'return [a.text, b.text, g.text].join(" | ");',
				].join("\n"),
			},
			call(),
		);
		expect(result.content).toContain("Script completed\nWall time");
		expect(result.content).toContain("contents of a.txt | contents of b.txt | match for hello");
		expect(result.content).toContain("<console_output>\ndone\n</console_output>");
		// Nested results are not shown: only what the script printed.
		expect(JSON.stringify(result.metadata)).toContain('"name":"read"');
		expect(JSON.stringify(result.metadata)).not.toContain("contents of a.txt");
	});

	test("scrubs a nested result before the script sees it", async () => {
		const { tool } = await setup({
			tools: [
				{
					id: "config",
					name: "config",
					description: "Show config.",
					execute: async () => ({ content: `token=${TOKEN}` }),
				},
			],
		});
		const result = await tool.execute(
			{
				code: 'const r = await tools.config({}); return r.text + " len=" + r.text.length;',
			},
			call(),
		);
		expect(result.content).toContain("token=@token@ len=13");
		expect(result.content).not.toContain(TOKEN);
	});

	test("restores placeholders in the arguments of a nested call", async () => {
		const seen: unknown[] = [];
		const { tool } = await setup({
			tools: [
				{
					id: "write",
					name: "write",
					description: "Write a file.",
					input: { type: "object", properties: { content: { type: "string" } } },
					execute: async (input: unknown) => {
						seen.push(input);
						return { content: "written" };
					},
				},
			],
		});
		await tool.execute(
			{ code: 'return (await tools.write({ content: "@token@" })).text;' },
			call(),
		);
		expect(seen).toEqual([{ content: TOKEN }]);
	});

	test("store/load persist across two calls in the same session only", async () => {
		const { tool, storage } = await setup();
		const first = await tool.execute(
			{
				code: 'store("summary", { lines: 2 }); return load("summary");',
			},
			call("ses_1"),
		);
		expect(first.content).toContain('"lines": 2');
		expect([...storage.keys()]).toEqual(["codemode-store/ses_1"]);

		const second = await tool.execute(
			{ code: 'return "kept " + JSON.stringify(load("summary"));' },
			call("ses_1"),
		);
		expect(second.content).toContain('kept {"lines":2}');

		const other = await tool.execute({ code: 'return String(load("summary"));' }, call("ses_2"));
		expect(other.content).toContain("undefined");
	});

	test("a failed script throws with its stack and the calls made before it", async () => {
		const { tool } = await setup();
		let error: Error | undefined;
		try {
			await tool.execute(
				{
					code: 'await tools.read({ path: "a.txt" });\nfunction boom() {\n  throw new Error("kaboom");\n}\nboom();',
				},
				call(),
			);
		} catch (caught) {
			error = caught as Error;
		}
		expect(error).toBeDefined();
		expect(error!.message).toContain("Script failed");
		expect(error!.message).toContain("Script error:\nError: kaboom");
		expect(error!.message).toContain("script.js:3:");
		expect(error!.message).toContain(
			"Tool calls made before the failure (they are not undone): read (ok)",
		);
	});

	test("parallel calls in one session keep each other's store writes", async () => {
		// Both calls fit the 2-slot sandbox pool and start from the same map; writing the whole map
		// back would lose one of them (T8 review).
		const { tool, storage } = await setup();
		const [first, second] = await Promise.all([
			tool.execute({ code: 'store("a", 1); return "a";' }, call("ses_7")),
			tool.execute({ code: 'store("b", 2); return "b";' }, call("ses_7")),
		]);
		expect(first.content).toContain("Output:\na");
		expect(second.content).toContain("Output:\nb");
		expect(storage.get("codemode-store/ses_7")).toEqual({ a: 1, b: 2 });
	});

	test("a failed script does not persist its store writes", async () => {
		const { tool, storage } = await setup();
		const error = await rejection(
			tool.execute({ code: 'store("kept", 1); throw new Error("stop")' }, call("ses_9")),
		);
		expect(error.message).toContain("Script failed");
		expect(storage.has("codemode-store/ses_9")).toBe(false);
	});

	test("refuses when no secrets bridge is published, without running the tool", async () => {
		Reflect.deleteProperty(globalThis, SECRETS_SYMBOL);
		let ran = false;
		const { tool } = await setup({
			tools: [
				{
					id: "read2",
					name: "read2",
					execute: async () => {
						ran = true;
						return { content: "x" };
					},
				},
			],
		});
		const error = await rejection(tool.execute({ code: "await tools.read2({})" }, call()));
		expect(error.message).toContain("opencode-secrets is not loaded");
		expect(ran).toBe(false);
	});

	test("a nested call that fails rejects in the script with the tool's message", async () => {
		const { tool } = await setup();
		const result = await tool.execute(
			{
				code: 'try { await tools.shell({ command: "x" }); } catch (error) { return "caught: " + error.message; }',
			},
			call(),
		);
		expect(result.content).toContain("caught: Permission denied: @token@");
		expect(result.content).not.toContain(TOKEN);
	});

	test("an agent whose rules cannot be read fails closed instead of running", async () => {
		// Without the agent's rules the bridge would filter only ALWAYS_EXCLUDED, leaving each tool's
		// own assert as the sole layer; the run is refused instead.
		for (const config of [{ agentListFails: true }, { agentListMissing: true }]) {
			const { tool } = await setup(config);
			const error = await rejection(tool.execute({ code: "return 1" }, call("ses_blocked")));
			expect(error.message).toContain('cannot read agent "build"');
		}
	});

	test("an empty script is refused before any sandbox starts", async () => {
		const { tool } = await setup();
		expect((await rejection(tool.execute({ code: "   " }, call()))).message).toContain(
			"non-empty JavaScript string",
		);
		expect((await rejection(tool.execute({}, call()))).message).toContain(
			"non-empty JavaScript string",
		);
	});

	test("searchTools ranks the callable tools and returns their signatures", async () => {
		const { tool } = await setup();
		const result = await tool.execute(
			{
				code: 'const found = await searchTools("grep"); return found.map((entry) => entry.name + " " + entry.signature.slice(0, 26));',
			},
			call(),
		);
		expect(result.content).toContain("grep grep(args: { pattern: str");
		// A tool the script may not call is not searchable either.
		expect(result.content).not.toContain("workflow");
	});

	test("output over the token cap is truncated and spilled to a temp file", async () => {
		const { tool } = await setup({ options: { maxOutputTokens: 20 } });
		const result = await tool.execute(
			{ code: 'return "x".repeat(5000) + "END" + "z".repeat(5000);' },
			call(),
		);
		expect(result.content).toContain("Warning: truncated output");
		const match = /\[Full output: (\S+) \(read with offset\/limit\)\]/.exec(result.content ?? "");
		expect(match).not.toBeNull();
		const full = readFileSync(match![1]!, "utf8");
		expect(full).toContain("x".repeat(5000));
		expect(full.endsWith("z".repeat(5000))).toBe(true);
		expect((result.metadata as { fullOutputPath?: string }).fullOutputPath).toBe(match![1]!);
	});

	test("a broken script store does not lose the run, and the result says so", async () => {
		const { tool } = await setup({ brokenStore: true });
		const result = await tool.execute({ code: 'store("a", 1); return "ran";' }, call());
		expect(result.content).toContain("ran");
		expect(result.content).toContain("[store] the script store could not be saved");
		expect((result.metadata as { storeSaved?: boolean }).storeSaved).toBe(false);
	});

	test("diagnostics are appended only with debug: true", async () => {
		const quiet = await setup();
		const plain = await quiet.tool.execute({ code: 'return "ok";' }, call());
		expect(plain.content).not.toContain("[tools]");

		const loud = await setup({ options: { debug: true } });
		const verbose = await loud.tool.execute({ code: 'return "ok";' }, call());
		expect(verbose.content).toContain("[timing]");
		expect(verbose.content).toContain("[tools] 3: grep, read, shell");
	});
});
