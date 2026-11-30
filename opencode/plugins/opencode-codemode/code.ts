/**
 * The model-facing surface of the `code` tool: its description and the text it
 * returns.
 *
 * Pi parity, adapted to what OpenCode 2.4.2 lets a plugin see:
 * - the description carries a compact TypeScript declaration per callable tool,
 *   generated from the tool's own input schema, inside a token budget; tools that
 *   do not fit are listed by name and found with `searchTools()` (Pi drops them
 *   from the description entirely and relies on its own discovery globals);
 * - only the script's output reaches the model — nested results never do;
 * - output over the token cap keeps its start and end, and the full text goes to
 *   a temp file whose path is in the result (Pi's head+tail + spill).
 *
 * The description is built once, at setup, from the tools registered then; a
 * plugin that registers tools later stays callable and searchable but is not
 * listed. `renderOutput` and `buildCodeDescription` are pure so the budget and
 * the truncation can be tested without OpenCode; only the spill touches disk
 * (one per-process directory, pruned so a long session cannot fill `/tmp`).
 */
import { mkdtempSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import type { SandboxResult } from "./sandbox/index.ts";

export const CODE_TOOL = "code";

/** Output budget, in estimated tokens (Pi's `max_output_tokens` default). */
export const MAX_OUTPUT_TOKENS = 10_000;
/** Pi estimates four characters per token for both budgets. */
export const CHARS_PER_TOKEN = 4;
/** Description budget for the tool declarations, in estimated tokens (Pi's `codemode.inlineBudget`). */
export const INLINE_BUDGET_TOKENS = 3_000;
export const INLINE_BUDGET_CHARS = INLINE_BUDGET_TOKENS * CHARS_PER_TOKEN;
/** A single rendered input type larger than this is not worth the description space. */
const MAX_SIGNATURE_CHARS = 2_000;
/** Longest description line kept in a declaration's doc comment. */
const MAX_DOC_CHARS = 120;
/** Depth of nested object types rendered inline; deeper fields become `unknown`. */
const MAX_TYPE_DEPTH = 3;

/** One callable tool, as the bridge lists it. */
export interface ToolDoc {
	readonly name: string;
	readonly description: string;
	readonly input: unknown;
}

/** What `await tools.<name>(args)` resolves to (see the bridge's `NestedResult`). */
const RESULT_TYPE = "{ text: string; output?: unknown; metadata?: Record<string, unknown> }";

const STATIC_INTRO = `Run JavaScript that calls other tools. The input is raw JavaScript (not JSON, no code fence), run as an async function body in a QuickJS sandbox: top-level \`await\` and \`return\` work. No Node, file system, network or timers.
- \`await tools.<name>(args)\` calls a tool and resolves to \`{ text, output?, metadata? }\`; a failed call rejects with an Error that carries the tool's error text. Use \`Promise.allSettled()\` to keep the calls that succeed. Only the script's output reaches you: nested results never do.
- \`console.log(...)\` (also \`info\`, \`warn\`, \`error\`) adds a line to a \`<console_output>\` block. \`store(key, value)\` / \`load(key)\` keep JSON between \`code\` calls in this session (256 KB per value, 1 MB total). \`await searchTools("query")\` ranks callable tools and returns \`{ name, signature, description }[]\`. A tool whose name is not an identifier is called as \`tools["name"](args)\`.
- Output over ${MAX_OUTPUT_TOKENS} tokens keeps its start and end; the full text is written to a temp file whose path is in the result.`;

/** The compact one-line TypeScript type of a tool's input schema. */
export function renderInputType(input: unknown): string {
	const schema = jsonSchemaOf(input);
	if (schema === undefined) return "unknown";
	const type = renderType(schema, 0);
	return type.length > MAX_SIGNATURE_CHARS ? "unknown" : type;
}

/** `name(args: { … }): Promise<{ text, … }>` for one tool. */
export function renderSignature(doc: ToolDoc): string {
	const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(doc.name) ? doc.name : JSON.stringify(doc.name);
	return `${key}(args: ${renderInputType(doc.input)}): Promise<${RESULT_TYPE}>;`;
}

/**
 * One declaration: the tool's first description line as a doc comment, then the
 * signature. Quoted keys mean the script must use `tools["name"]`.
 */
function renderDeclaration(doc: ToolDoc): string {
	const first = doc.description.trim().split(/\r?\n/, 1)[0] ?? "";
	const line = first.replaceAll("*/", "*\\/");
	const doc_ =
		line === ""
			? ""
			: `  /** ${line.length > MAX_DOC_CHARS ? `${line.slice(0, MAX_DOC_CHARS - 1)}…` : line} */\n`;
	return `${doc_}  ${renderSignature(doc)}`;
}

/** The tool's own description and signature, for `searchTools()` results. */
export function describeTool(doc: ToolDoc): {
	name: string;
	signature: string;
	description: string;
} {
	return { name: doc.name, signature: renderSignature(doc), description: doc.description.trim() };
}

/**
 * The line naming the tools the budget could not fit; `more` counts the names the
 * list itself could not hold.
 */
function omittedLine(names: readonly string[], more: number): string {
	const total = names.length + more;
	const listed = names.length === 0 ? "" : `: ${names.join(", ")}${more > 0 ? ", …" : ""}`;
	const rest = names.length > 0 && more > 0 ? ` and ${more} more` : "";
	return `Not listed (${total} over the inline budget)${listed}${rest}\nCall \`await searchTools("query")\` for a signature and description.`;
}

/**
 * The `code` description: a short static intro plus declarations for as many
 * tools as fit the budget, in the given order (the caller decides which tools go
 * first; names are not re-sorted). Tools that do not fit are named, with a
 * pointer to `searchTools()`; when even their names overflow, the list itself is
 * truncated. The static intro is never truncated, so a budget smaller than it
 * cannot be met.
 */
export function buildCodeDescription(
	tools: readonly ToolDoc[],
	options: { maxChars?: number; intro?: string } = {},
): string {
	const budget = options.maxChars ?? INLINE_BUDGET_CHARS;
	const intro = options.intro ?? STATIC_INTRO;
	const sorted = [...tools];
	const head =
		sorted.length === 0
			? `${intro}\n\nNo nested tools are callable from a script right now.`
			: `${intro}\n\nNested tools (call them as \`await tools.<name>({ ...args })\`):`;
	const assemble = (declarations: readonly string[], omitted: string | undefined): string => {
		const parts = [head];
		if (declarations.length > 0) {
			parts.push(`\`\`\`ts\ndeclare const tools: {\n${declarations.join("\n")}\n};\n\`\`\``);
		}
		if (omitted !== undefined) parts.push(omitted);
		return parts.join("\n\n");
	};
	// Fill greedily, then give back declarations until the assembled text — the names of the tools
	// that did not fit included — is inside the budget.
	const wrapper = "```ts\ndeclare const tools: {\n};\n```".length;
	const declarations: string[] = [];
	let used = head.length + wrapper + 2;
	let count = 0;
	for (; count < sorted.length; count++) {
		const declaration = renderDeclaration(sorted[count]!);
		if (used + declaration.length + 1 > budget) break;
		declarations.push(declaration);
		used += declaration.length + 1;
	}
	const remainingNames = () => sorted.slice(count).map((tool) => tool.name);
	for (;;) {
		const names = remainingNames();
		if (names.length === 0) return assemble(declarations, undefined);
		if (assemble(declarations, omittedLine(names, 0)).length <= budget)
			return assemble(declarations, omittedLine(names, 0));
		if (declarations.length === 0) break;
		declarations.pop();
		count--;
	}
	// No declaration fits, and neither does the whole list: keep as many names as the budget holds
	// and count the rest, so the description stays inside the budget it claims to respect.
	const names = remainingNames();
	for (let kept = names.length - 1; kept >= 0; kept--) {
		const text = assemble(declarations, omittedLine(names.slice(0, kept), names.length - kept));
		if (text.length <= budget) return text;
	}
	return assemble(declarations, omittedLine([], names.length));
}

/** The JSON Schema of a tool's input, when it has one this module can render. */
function jsonSchemaOf(input: unknown): Record<string, unknown> | undefined {
	if (Schema.isSchema(input as never)) {
		try {
			const document = Schema.toJsonSchemaDocument(input as never) as { schema?: unknown };
			const schema = document.schema;
			if (typeof schema === "object" && schema !== null) return schema as Record<string, unknown>;
		} catch {
			// A schema the generator rejects renders as `unknown`; the tool is still callable.
		}
		return undefined;
	}
	if (typeof input === "object" && input !== null) return input as Record<string, unknown>;
	return undefined;
}

function baseType(type: unknown): string {
	if (Array.isArray(type)) {
		const types = [...new Set(type.map(baseType))];
		return types.length === 1 ? types[0]! : `(${types.join(" | ")})`;
	}
	switch (type) {
		case "string":
			return "string";
		case "number":
		case "integer":
			return "number";
		case "boolean":
			return "boolean";
		case "null":
			return "null";
		default:
			return "unknown";
	}
}

/** Effect's `Schema.optional` widens a number to also accept these string literals. */
const SPECIAL_NUMBERS = new Set(["Infinity", "-Infinity", "NaN"]);

function isSpecialNumberLiteral(schema: unknown): boolean {
	if (typeof schema !== "object" || schema === null) return false;
	const node = schema as Record<string, unknown>;
	return (
		node.type === "string" &&
		Array.isArray(node.enum) &&
		node.enum.length > 0 &&
		node.enum.every((value) => typeof value === "string" && SPECIAL_NUMBERS.has(value))
	);
}

function renderType(schema: unknown, depth: number): string {
	if (typeof schema !== "object" || schema === null) return "unknown";
	const node = schema as Record<string, unknown>;
	if (node.const !== undefined) return JSON.stringify(node.const) ?? "unknown";
	if (Array.isArray(node.enum) && node.enum.length > 0) {
		// A long enum says no more than its base type and costs several times as much.
		if (node.enum.length > 6) return baseType(node.type);
		return [...new Set(node.enum.map((value) => JSON.stringify(value) ?? "unknown"))].join(" | ");
	}
	const variants = (
		Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : undefined
	) as unknown[] | undefined;
	if (variants !== undefined) {
		// Effect's `Schema.optional` is `T | null`; the `?` on the property already says it, and the
		// string literals a number accepts (`"Infinity"`, `"NaN"`) say nothing a reader needs.
		const kept = variants.filter((variant) => !isSpecialNumberLiteral(variant));
		const types = [
			...new Set(
				kept.map((variant) => renderType(variant, depth)).filter((type) => type !== "null"),
			),
		];
		return types.length === 0 ? "null" : types.join(" | ");
	}
	if (node.type === "object" || node.properties !== undefined) {
		if (depth >= MAX_TYPE_DEPTH) return "unknown";
		const properties = node.properties as Record<string, unknown> | undefined;
		if (properties === undefined) return "Record<string, unknown>";
		const required = new Set(Array.isArray(node.required) ? node.required.map(String) : []);
		const fields = Object.entries(properties).map(([name, field]) => {
			const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
			return `${key}${required.has(name) ? "" : "?"}: ${renderType(field, depth + 1)}`;
		});
		return fields.length === 0 ? "{}" : `{ ${fields.join("; ")} }`;
	}
	if (node.type === "array") return `Array<${renderType(node.items, depth + 1)}>`;
	return baseType(node.type);
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export interface RenderedOutput {
	text: string;
	/** Set when the full output was spilled because it passed the token cap. */
	fullOutputPath?: string;
}

/** Spill files kept per process; older ones are deleted on the next spill. */
export const MAX_SPILL_FILES = 20;

let spillDirectory: string | undefined;
let spillSeq = 0;

function spillingDirectory(): string {
	spillDirectory ??= mkdtempSync(join(tmpdir(), "opencode-codemode-"));
	return spillDirectory;
}

/** Deletes all but the newest `MAX_SPILL_FILES` spills; a failure is logged, never fatal. */
function pruneSpills(directory: string): void {
	try {
		const seqs = readdirSync(directory)
			.map((name) => /^output-(\d+)\.txt$/.exec(name))
			.filter((match) => match !== null)
			.map((match) => Number(match[1]))
			.sort((a, b) => a - b);
		for (const seq of seqs.slice(0, Math.max(0, seqs.length - MAX_SPILL_FILES))) {
			unlinkSync(join(directory, `output-${seq}.txt`));
		}
	} catch (error) {
		// `shortcut: best effort — a stale spill file costs disk, and failing the run over it costs the
		// model its output. Prune again once the directory grows unexpectedly.
		console.error(
			`[opencode-codemode] could not prune spill files in ${directory}: ${String(error)}`,
		);
	}
}

/**
 * Writes text to the process's spill directory, pruning older spills; a failure becomes part of the
 * result. One directory per process keeps a truncated-output script from leaking a temp dir each time
 * (T8 review).
 */
export function spillToTempFile(text: string): { path?: string; error?: string } {
	try {
		const directory = spillingDirectory();
		const path = join(directory, `output-${++spillSeq}.txt`);
		writeFileSync(path, text, "utf8");
		pruneSpills(directory);
		return { path };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value, null, 2) ?? "undefined";
}

/**
 * The text the model sees: header, the script's own output (value, console), and
 * on failure the error with its QuickJS stack and the calls made before it — the
 * same shape Pi's `codemode` returns. Over `maxTokens` it keeps the head and the
 * tail and spills the full text to a temp file.
 */
export function renderOutput(
	result: SandboxResult,
	options: { maxTokens?: number; spill?: (text: string) => { path?: string; error?: string } } = {},
): RenderedOutput {
	const parts: string[] = [
		result.ok ? "Script completed" : "Script failed",
		`Wall time ${(result.timings.wallMs / 1000).toFixed(1)} seconds`,
	];
	const output: string[] = [];
	if (result.ok && result.value !== undefined) output.push(valueText(result.value));
	if (result.logs.length > 0) output.push("<console_output>", ...result.logs, "</console_output>");
	if (result.logsDropped !== undefined) {
		output.push(`[${result.logsDropped} console line(s) dropped: output cap]`);
	}
	if (output.length > 0) parts.push("Output:", ...output);
	if (!result.ok) {
		const error = result.error;
		const head = `${error?.name ?? "Error"}: ${error?.message ?? "unknown failure"}`;
		// QuickJS's `stack` holds the frames only, so the message line comes first.
		parts.push("Script error:", head);
		if (error?.stack !== undefined && error.stack.trim() !== "") parts.push(error.stack.trimEnd());
		if (result.calls.length > 0) {
			parts.push(
				`Tool calls made before the failure (they are not undone): ${result.calls
					.map((call) => `${call.name} (${call.status})`)
					.join(", ")}`,
			);
		}
	}
	const text = parts.join("\n");
	const maxTokens = options.maxTokens ?? MAX_OUTPUT_TOKENS;
	const budget = maxTokens * CHARS_PER_TOKEN;
	if (text.length <= budget) return { text };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const removed = text.length - headChars - tailChars;
	const spilled = (options.spill ?? spillToTempFile)(text);
	const truncated = `Warning: truncated output (original token count: ${Math.ceil(text.length / CHARS_PER_TOKEN)})\nTotal output lines: ${text.split("\n").length}\n\n${text.slice(0, headChars)}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${text.slice(-tailChars)}`;
	const note =
		spilled.path === undefined
			? `\n\n[Could not save the full output: ${spilled.error ?? "unknown error"}]`
			: `\n\n[Full output: ${spilled.path} (read with offset/limit)]`;
	return {
		text: `${truncated}${note}`,
		...(spilled.path === undefined ? {} : { fullOutputPath: spilled.path }),
	};
}
