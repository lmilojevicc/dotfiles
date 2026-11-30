import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { Schema } from "effect";
import {
	CHARS_PER_TOKEN,
	INLINE_BUDGET_CHARS,
	MAX_OUTPUT_TOKENS,
	MAX_SPILL_FILES,
	buildCodeDescription,
	describeTool,
	renderInputType,
	renderOutput,
	renderSignature,
	spillToTempFile,
	type ToolDoc,
} from "../code.ts";
import { rankTools } from "../search.ts";
import type { SandboxResult } from "../sandbox/index.ts";

const doc = (name: string, description = "", input: unknown = {}): ToolDoc => ({
	name,
	description,
	input,
});

const result = (overrides: Partial<SandboxResult> = {}): SandboxResult => ({
	ok: true,
	value: undefined,
	logs: [],
	calls: [],
	timings: { queueMs: 0, wallMs: 12 },
	...overrides,
});

describe("renderInputType", () => {
	test("renders an Effect schema object compactly", () => {
		const input = Schema.Struct({
			path: Schema.String,
			offset: Schema.optional(Schema.Number),
			mode: Schema.optional(Schema.Literals(["a", "b"])),
		});
		expect(renderInputType(input)).toBe('{ path: string; offset?: number; mode?: "a" | "b" }');
	});

	test("renders a raw JSON Schema for a plugin tool", () => {
		expect(
			renderInputType({
				type: "object",
				properties: {
					pattern: { type: "string", minLength: 1 },
					limit: { type: "number" },
					exclude: { type: "array", items: { type: "string" } },
				},
				required: ["pattern"],
			}),
		).toBe("{ pattern: string; limit?: number; exclude?: Array<string> }");
	});

	test("quotes keys that are not identifiers and truncates a long enum", () => {
		expect(
			renderInputType({
				type: "object",
				properties: {
					"multi-edit": { type: "string" },
					level: { type: "string", enum: ["a", "b", "c", "d", "e", "f", "g"] },
				},
			}),
		).toBe('{ "multi-edit"?: string; level?: string }');
	});

	test("degrades to unknown for an unreadable or enormous schema", () => {
		expect(renderInputType(undefined)).toBe("unknown");
		expect(
			renderInputType({
				type: "object",
				properties: Object.fromEntries(
					Array.from({ length: 300 }, (_, i) => [
						`field${i}`,
						{ type: "object", properties: { nested: { type: "string" } } },
					]),
				),
			}),
		).toBe("unknown");
	});
});

describe("renderSignature", () => {
	test("declares one tool as a member of `tools`", () => {
		expect(
			renderSignature(
				doc("read", "Read a file", { type: "object", properties: { path: { type: "string" } } }),
			),
		).toBe(
			"read(args: { path?: string }): Promise<{ text: string; output?: unknown; metadata?: Record<string, unknown> }>;",
		);
	});

	test('quotes a name that is not an identifier, so the script uses tools["name"]', () => {
		expect(renderSignature(doc("a-b"))).toStartWith('"a-b"(args: unknown): Promise<');
	});
});

describe("buildCodeDescription", () => {
	const tools = [
		doc("read", "Read a file.\nLonger guidance that does not belong here.", {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
		}),
		doc("grep", "Search file contents.", {
			type: "object",
			properties: { pattern: { type: "string" } },
		}),
		doc("shell", "Run a command.", { type: "object", properties: { command: { type: "string" } } }),
	];

	test("lists every tool with its first description line and a signature", () => {
		const description = buildCodeDescription(tools);
		expect(description).toContain("Run JavaScript that calls other tools.");
		expect(description).toContain("```ts\ndeclare const tools: {");
		expect(description).toContain("/** Read a file. */");
		expect(description).toContain("read(args: { path: string }): Promise<{ text: string;");
		expect(description).toContain("grep(args: { pattern?: string }): Promise<");
		expect(description).not.toContain("Longer guidance");
		expect(description).not.toContain("Not listed");
		expect(description.length).toBeLessThanOrEqual(INLINE_BUDGET_CHARS);
	});

	test("keeps the static parts and names the tools over the budget", () => {
		const description = buildCodeDescription(tools, { maxChars: 1_400 });
		expect(description.length).toBeLessThanOrEqual(1_400);
		expect(description).toContain("Run JavaScript that calls other tools.");
		expect(description).toContain("Not listed (");
		expect(description).toContain('await searchTools("query")');
		// The listed subset is well-formed: every opened declaration block is closed.
		expect((description.match(/```ts/g) ?? []).length).toBe(
			(description.match(/```/g) ?? []).length / 2,
		);
		for (const name of ["read", "grep", "shell"]) expect(description).toContain(name);
	});

	test("keeps the caller's order, so the useful tools get the budget first", () => {
		const description = buildCodeDescription([
			doc("read", "Read a file."),
			doc("aaa_late", "Late."),
		]);
		expect(description.indexOf("read(args:")).toBeLessThan(description.indexOf("aaa_late(args:"));
	});

	test("says so when no tool is callable", () => {
		expect(buildCodeDescription([])).toContain("No nested tools are callable");
	});

	test("fits the real budget with a realistic tool set", () => {
		const many: ToolDoc[] = Array.from({ length: 25 }, (_, i) =>
			doc(`tool_${i}`, `Tool number ${i} does something useful.`, {
				type: "object",
				properties: {
					path: { type: "string" },
					limit: { type: "number" },
					recursive: { type: "boolean" },
				},
			}),
		);
		const description = buildCodeDescription(many);
		expect(description.length).toBeLessThanOrEqual(INLINE_BUDGET_CHARS);
		expect(description).not.toContain("Not listed");
		// A smaller budget drops declarations instead of overflowing the description.
		const tight = buildCodeDescription(many, { maxChars: 3_000 });
		expect(tight.length).toBeLessThanOrEqual(3_000);
		expect(tight).toContain("Not listed (");
		expect(tight).toContain('`await searchTools("query")`');
	});

	test("truncates the name list when even that overflows the budget", () => {
		const many = Array.from({ length: 40 }, (_, i) =>
			doc(`pi-web-access_web_search_${i}`, "Search the web."),
		);
		// The intro alone is 1,011 chars, so nothing fits beside it at these budgets.
		const tiny = buildCodeDescription(many, { maxChars: 1_200 });
		expect(tiny.length).toBeLessThanOrEqual(1_200);
		expect(tiny).toContain("Not listed (40 over the inline budget)");
		expect(tiny).toContain('await searchTools("query")');
		expect(tiny).not.toContain("declare const tools");

		// A little more room lists the first names and counts the rest.
		const some = buildCodeDescription(many, { maxChars: 1_300 });
		expect(some.length).toBeLessThanOrEqual(1_300);
		expect(some).toContain("Not listed (40 over the inline budget): pi-web-access_web_search_0, ");
		expect(some).toMatch(/ … and \d+ more\n/);
	});

	test("a budget smaller than the static intro is the only case left over it", () => {
		const description = buildCodeDescription([doc("read", "Read a file.")], { maxChars: 200 });
		expect(description).toContain("Run JavaScript that calls other tools.");
		expect(description).toContain("Not listed (1 over the inline budget)");
	});

	test("describeTool returns the signature searchTools hands back", () => {
		expect(describeTool(doc("read", " Read a file ", { type: "object", properties: {} }))).toEqual({
			name: "read",
			signature:
				"read(args: {}): Promise<{ text: string; output?: unknown; metadata?: Record<string, unknown> }>;",
			description: "Read a file",
		});
	});
});

describe("rankTools", () => {
	const documents = [
		{ name: "ffgrep", description: "Grep file contents with a literal or regex pattern." },
		{ name: "fffind", description: "Find files by path or glob." },
		{ name: "read", description: "Read a file from disk." },
		{ name: "write", description: "Write a file to disk." },
		{ name: "shell", description: "Run a shell command." },
	];

	test("ranks the tool whose name matches first", () => {
		expect(rankTools("grep", documents)[0]?.name).toBe("ffgrep");
		expect(rankTools("find files", documents)[0]?.name).toBe("fffind");
	});

	test("drops tools that match no query token", () => {
		expect(rankTools("nonexistent", documents)).toEqual([]);
	});

	test("honours a limit and is deterministic for ties", () => {
		const matches = rankTools("file", documents, 2);
		expect(matches).toHaveLength(2);
		expect(matches.map((match) => match.name)).toEqual(
			rankTools("file", documents, 2).map((m) => m.name),
		);
	});

	test("an empty query returns nothing", () => {
		expect(rankTools("   ", documents)).toEqual([]);
		expect(rankTools("file", documents, 0)).toEqual([]);
	});
});

describe("renderOutput", () => {
	test("renders a completed script with its value and console output", () => {
		const rendered = renderOutput(result({ value: { a: 1 }, logs: ["one", "two"] }));
		expect(rendered.text).toBe(
			'Script completed\nWall time 0.0 seconds\nOutput:\n{\n  "a": 1\n}\n<console_output>\none\ntwo\n</console_output>',
		);
	});

	test("renders a string value verbatim and reports dropped console lines", () => {
		const rendered = renderOutput(result({ value: "hello", logsDropped: 3 }));
		expect(rendered.text).toContain("Output:\nhello");
		expect(rendered.text).toContain("[3 console line(s) dropped: output cap]");
	});

	test("renders a failed script with its stack and the calls made before it", () => {
		const rendered = renderOutput(
			result({
				ok: false,
				error: {
					kind: "script",
					name: "TypeError",
					message: "boom",
					stack: "    at <anonymous> (script.js:2:9)",
				},
				calls: [
					{ name: "read", status: "ok", durationMs: 1 },
					{ name: "grep", status: "error", durationMs: 2 },
				],
			}),
		);
		expect(rendered.text).toContain("Script failed");
		expect(rendered.text).toContain(
			"Script error:\nTypeError: boom\n    at <anonymous> (script.js:2:9)",
		);
		expect(rendered.text).toContain(
			"Tool calls made before the failure (they are not undone): read (ok), grep (error)",
		);
	});

	test("truncates head+tail over the token cap and spills the full text", () => {
		const long = "x".repeat(2_000);
		const spilled: string[] = [];
		const rendered = renderOutput(result({ value: long }), {
			maxTokens: 10,
			spill: (text) => {
				spilled.push(text);
				return { path: "/tmp/full-output.txt" };
			},
		});
		expect(spilled[0]).toContain("x".repeat(100));
		expect(rendered.text).toContain("Warning: truncated output");
		expect(rendered.text).toContain("tokens truncated");
		expect(rendered.text).toContain("[Full output: /tmp/full-output.txt (read with offset/limit)]");
		expect(rendered.fullOutputPath).toBe("/tmp/full-output.txt");
		expect(rendered.text.length).toBeLessThan(10 * CHARS_PER_TOKEN + 400);
	});

	test("reports a spill that could not be written instead of losing the result", () => {
		const rendered = renderOutput(result({ value: "y".repeat(2_000) }), {
			maxTokens: 10,
			spill: () => ({ error: "disk full" }),
		});
		expect(rendered.text).toContain("[Could not save the full output: disk full]");
		expect(rendered.fullOutputPath).toBeUndefined();
	});

	test("keeps one spill directory per process and prunes the oldest spills", () => {
		const paths = Array.from(
			{ length: MAX_SPILL_FILES + 5 },
			(_, i) => spillToTempFile(`output ${i}`).path,
		);
		expect(paths.every((path) => path !== undefined)).toBe(true);
		const directories = new Set(paths.map((path) => path!.slice(0, path!.lastIndexOf("/"))));
		expect(directories.size).toBe(1);
		const kept = readdirSync([...directories][0]!).filter((name) => /^output-\d+\.txt$/.test(name));
		expect(kept.length).toBe(MAX_SPILL_FILES);
		expect(readFileSync(paths.at(-1)!, "utf8")).toBe(`output ${MAX_SPILL_FILES + 4}`);
		expect(existsSync(paths[0]!)).toBe(false);
	});

	test("keeps the default cap at 10K tokens", () => {
		expect(MAX_OUTPUT_TOKENS).toBe(10_000);
	});
});
