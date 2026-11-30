/** The OpenCode wiring: in-place update of the built-in edit, permissions, file I/O. Uses a fake plugin context. */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { deps, DESCRIPTION, GUIDANCE, INPUT, TOOL } from "../index.ts";

let root: string;
let ws: string;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "opencode-multi-edit-"));
	ws = join(root, "ws");
	mkdirSync(join(root, "other"), { recursive: true });
});
beforeEach(() => {
	rmSync(ws, { recursive: true, force: true });
	mkdirSync(ws, { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const stockExecute = async () => ({ output: "stock" });
const stock = () => ({
	id: TOOL,
	name: TOOL,
	description: "stock edit",
	input: { type: "object" },
	output: "String",
	options: { codemode: false, permission: "edit" },
	execute: stockExecute,
});

async function load(
	options: Record<string, unknown> = {},
	opts: { deny?: string; builtin?: boolean; onAssert?: (input: any) => void } = {},
) {
	const tools = new Map<string, any>(opts.builtin === false ? [] : [[TOOL, stock()]]);
	const asserts: any[] = [];
	const hooks = new Map<string, Function[]>();
	const errors: string[] = [];
	const ctx = {
		options,
		location: { directory: ws, project: { directory: ws } },
		permission: {
			assert: async (input: any) => {
				asserts.push(input);
				opts.onAssert?.(input);
				if (input.action === opts.deny) throw new Error(`denied: ${opts.deny}`);
			},
		},
		tool: {
			transform: async (fn: (editor: any) => void) =>
				fn({
					get: (id: string) => tools.get(id),
					update: (id: string, update: (tool: any) => void) => {
						const current = tools.get(id);
						if (!current) return;
						const tool = { ...current };
						update(tool);
						tools.set(id, { ...tool, id, name: current.name });
					},
				}),
			hook: async (name: string, fn: Function) =>
				hooks.set(`tool.${name}`, [...(hooks.get(`tool.${name}`) ?? []), fn]),
		},
		session: {
			hook: async (name: string, fn: Function) =>
				hooks.set(`session.${name}`, [...(hooks.get(`session.${name}`) ?? []), fn]),
		},
	};
	const original = console.error;
	console.error = (message: string) => errors.push(message);
	try {
		await plugin.setup(ctx);
	} finally {
		console.error = original;
	}
	return {
		tools,
		asserts,
		hooks,
		errors,
		run: (input: any) => tools.get(TOOL).execute(input, call),
	};
}

const call = { sessionID: "ses_1", agent: "build", messageID: "msg_1", id: "call_1" };
const write = (name: string, text: string) => {
	writeFileSync(join(ws, name), text);
	return join(ws, name);
};

test("updates the built-in edit in place: same name and options, new schema and description", async () => {
	const { tools } = await load();
	const tool = tools.get(TOOL);
	expect(tool.name).toBe(TOOL);
	expect(tool.options).toEqual({ codemode: false, permission: "edit" });
	expect(tool.output).toBe("String");
	expect(tool.description).toBe(DESCRIPTION);
	expect(tool.input).toBe(INPUT);
	expect(tool.execute).not.toBe(stockExecute);
	expect(DESCRIPTION).toContain("`1: `");
});

test("missing built-in edit is logged, not silently ignored", async () => {
	const { tools, errors } = await load({}, { builtin: false });
	expect(tools.size).toBe(0);
	expect(errors.join("\n")).toContain('built-in "edit" tool is not registered');
});

test("disabled leaves the built-in alone", async () => {
	const { tools } = await load({ enabled: false });
	expect(tools.get(TOOL).execute).toBe(stockExecute);
});

test("multiple edits apply atomically in one write, with an edit permission carrying the diff", async () => {
	const file = write("a.txt", "alpha\nbeta\ngamma\n");
	const { run, asserts } = await load();
	const result = await run({
		path: "a.txt",
		edits: [
			{ oldText: "alpha", newText: "ALPHA" },
			{ oldText: "gamma", newText: "GAMMA" },
		],
	});
	expect(readFileSync(file, "utf8")).toBe("ALPHA\nbeta\nGAMMA\n");
	expect(result.output).toContain("2 block(s)");
	expect(result.metadata.files[0]).toMatchObject({
		file: "a.txt",
		status: "modified",
		additions: 2,
		deletions: 2,
	});
	expect(asserts).toHaveLength(1);
	expect(asserts[0]).toMatchObject({
		action: "edit",
		resources: ["a.txt"],
		save: ["*"],
		sessionID: "ses_1",
		agent: "build",
		source: { type: "tool", messageID: "msg_1", id: "call_1" },
	});
	expect(asserts[0].metadata.files[0].patch).toContain("+ALPHA");
});

test("duplicate match fails with no write", async () => {
	const text = "x = 1\nx = 1\ny = 2\n";
	const file = write("d.txt", text);
	const { run, asserts } = await load();
	await expect(
		run({
			path: "d.txt",
			edits: [
				{ oldText: "y = 2", newText: "y = 3" },
				{ oldText: "x = 1", newText: "x = 0" },
			],
		}),
	).rejects.toThrow(/occurrences of edits\[1\]/);
	expect(readFileSync(file, "utf8")).toBe(text);
	// The failure is reported only after edit approval, without a diff.
	expect(asserts).toHaveLength(1);
	expect(asserts[0].metadata).toBeUndefined();
});

test("overlapping edits fail with no write", async () => {
	const file = write("o.txt", "abcdef\n");
	const { run } = await load();
	await expect(
		run({
			path: "o.txt",
			edits: [
				{ oldText: "abcd", newText: "1" },
				{ oldText: "cdef", newText: "2" },
			],
		}),
	).rejects.toThrow(/overlap/);
	expect(readFileSync(file, "utf8")).toBe("abcdef\n");
});

test("not found fails with no write", async () => {
	const file = write("n.txt", "hello\n");
	const { run } = await load();
	await expect(
		run({
			path: "n.txt",
			edits: [
				{ oldText: "hello", newText: "hi" },
				{ oldText: "nope", newText: "x" },
			],
		}),
	).rejects.toThrow(/Could not find edits\[1\]/);
	expect(readFileSync(file, "utf8")).toBe("hello\n");
});

test("CRLF file stays CRLF and a BOM is kept", async () => {
	const file = write("c.txt", "\uFEFFone\r\ntwo\r\nthree\r\n");
	const { run } = await load();
	await run({
		path: "c.txt",
		edits: [
			{ oldText: "two", newText: "2\nextra" },
			{ oldText: "three", newText: "3" },
		],
	});
	expect(readFileSync(file, "utf8")).toBe("\uFEFFone\r\n2\r\nextra\r\n3\r\n");
});

test("denied edit permission writes nothing", async () => {
	const file = write("p.txt", "a\n");
	const { run } = await load({}, { deny: "edit" });
	await expect(run({ path: "p.txt", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow(
		"denied: edit",
	);
	expect(readFileSync(file, "utf8")).toBe("a\n");
});

test("a path outside the workspace asks external_directory first", async () => {
	const file = join(root, "other", "e.txt");
	writeFileSync(file, "a\n");
	const { run, asserts } = await load();
	await run({ path: file, edits: [{ oldText: "a", newText: "b" }] });
	expect(asserts.map((item) => item.action)).toEqual(["external_directory", "edit"]);
	expect(asserts[0].resources).toEqual([`${join(root, "other")}/*`]);
	expect(asserts[1].resources).toEqual([file]);
	expect(readFileSync(file, "utf8")).toBe("b\n");
});

test("denied external_directory reads nothing", async () => {
	const file = join(root, "other", "secret.txt");
	writeFileSync(file, "a\n");
	const { run, asserts } = await load({}, { deny: "external_directory" });
	await expect(run({ path: file, edits: [{ oldText: "zzz", newText: "b" }] })).rejects.toThrow(
		"denied",
	);
	expect(asserts).toHaveLength(1);
});

test("missing file and directory fail clearly", async () => {
	const { run } = await load();
	await expect(run({ path: "nope.txt", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow(
		"File not found",
	);
	mkdirSync(join(ws, "dir"));
	await expect(run({ path: "dir", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow(
		"is a directory",
	);
});

test("execute.before normalizes legacy input for the edit tool only", async () => {
	const { hooks } = await load();
	const [hook] = hooks.get("tool.execute.before")!;
	const edit = { tool: TOOL, input: { filePath: "a", oldString: "x", newString: "y" } };
	hook!(edit);
	expect(edit.input).toEqual({ path: "a", edits: [{ oldText: "x", newText: "y" }] });
	const other = { tool: "write", input: { oldString: "x", newString: "y" } };
	hook!(other);
	expect(other.input).toEqual({ oldString: "x", newString: "y" });
});

test("the base prompt's stock edit guidance is rewritten when edit is offered", async () => {
	const { hooks } = await load();
	const [hook] = hooks.get("session.context")!;
	const stockLine =
		"- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ.";
	const event = { system: [{ text: `intro\n${stockLine}\n- other` }], tools: { edit: {} } };
	hook!(event);
	expect(event.system[0]!.text).toBe(`intro\n${GUIDANCE}\n- other`);
	const gpt = { system: [{ text: `intro\n${stockLine}` }], tools: { patch: {} } };
	hook!(gpt);
	expect(gpt.system[0]!.text).toContain("oldString");
	expect(hooks.get("session.compaction")).toHaveLength(1);
	expect(hooks.get("session.generate")).toHaveLength(1);
});

/**
 * The key-dropping part of OpenCode's built-in `opencode.tool.input.repair` execute.before hook
 * (core/src/plugin/tool-input-repair.ts), which runs before plugin hooks: a stringified object or
 * array is parsed, and keys an object schema does not declare are deleted when it says
 * `additionalProperties: false`.
 */
function repair(value: any, schema: any): any {
	if (typeof value === "string" && (schema?.type === "object" || schema?.type === "array")) {
		try {
			value = JSON.parse(value);
		} catch {}
	}
	if (schema?.type === "array" && Array.isArray(value))
		return value.map((item) => repair(item, schema.items));
	if (schema?.type !== "object" || !value || typeof value !== "object" || Array.isArray(value))
		return value;
	const properties = schema.properties ?? {};
	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		if (!Object.hasOwn(properties, key)) {
			if (schema.additionalProperties === false) continue;
			result[key] = item;
			continue;
		}
		result[key] = repair(item, properties[key]);
	}
	return result;
}

test("legacy input survives OpenCode's input repair, then converts and edits", async () => {
	const file = write("r.txt", "old line\n");
	const { hooks, run } = await load();
	const [hook] = hooks.get("tool.execute.before")!;
	for (const input of [
		{ path: "r.txt", oldString: "old", newString: "new" },
		{ filePath: "r.txt", oldText: "old", newText: "new" },
		{ path: "r.txt", edits: [{ oldString: "old", newString: "new" }] },
		{ path: "r.txt", edits: '[{"oldText":"old","newText":"new"}]' },
	]) {
		writeFileSync(file, "old line\n");
		const event = { tool: TOOL, input: repair(input, INPUT) };
		hook!(event);
		expect(event.input).toEqual({ path: "r.txt", edits: [{ oldText: "old", newText: "new" }] });
		await run(event.input);
		expect(readFileSync(file, "utf8")).toBe("new line\n");
	}
	// The reason INPUT has no `additionalProperties: false`: with it, repair drops the legacy keys first.
	const strict = { ...INPUT, additionalProperties: false };
	expect(repair({ path: "r.txt", oldString: "old", newString: "new" }, strict)).toEqual({
		path: "r.txt",
	});
});

test("without the built-in edit, neither hook touches another tool named edit", async () => {
	const { hooks } = await load({}, { builtin: false });
	const event = { tool: TOOL, input: { oldString: "x", newString: "y" } };
	for (const hook of hooks.get("tool.execute.before") ?? []) hook(event);
	expect(event.input).toEqual({ oldString: "x", newString: "y" });
	const stockLine =
		"- Use the edit tool for targeted changes to existing text files. It replaces `oldString`.";
	const context = { system: [{ text: stockLine }], tools: { edit: {} } };
	for (const hook of hooks.get("session.context") ?? []) hook(context);
	expect(context.system[0]!.text).toBe(stockLine);
});

test("a change made while the edit permission is pending is not overwritten", async () => {
	const file = write("race.txt", "a\nb\n");
	const { run } = await load(
		{},
		{ onAssert: (input) => input.action === "edit" && writeFileSync(file, "someone else\n") },
	);
	await expect(run({ path: "race.txt", edits: [{ oldText: "a", newText: "A" }] })).rejects.toThrow(
		/changed while waiting for approval/,
	);
	expect(readFileSync(file, "utf8")).toBe("someone else\n");
});

test("without the diff package the built-in edit stays and the hooks stay off", async () => {
	const original = deps.importDiff;
	deps.importDiff = () => Promise.reject(new Error("Cannot find package 'diff'"));
	try {
		const { tools, hooks, errors } = await load();
		expect(tools.get(TOOL).description).toBe("stock edit");
		expect(hooks.size).toBe(0);
		expect(errors.join("\n")).toContain('cannot load the "diff" package');
	} finally {
		deps.importDiff = original;
	}
});
