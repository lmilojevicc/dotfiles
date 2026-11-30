/**
 * Nested tool-call bridge: what a script may call, and how a nested call is
 * dispatched.
 *
 * OpenCode 2.4.2 dispatches a tool call through core's `executeTool` (input
 * decoding → `execute.before` hooks → handler → `execute.after` hooks → image
 * normalization). Plugins only get `ctx.tool.list()`, whose `execute` is the raw
 * handler; core's pipeline is not reachable (T8a spike, §3.1). This module
 * rebuilds the parts a plugin can reach, and closes the one gap that matters for
 * secrets with the `opencode-secrets` bridge (see `./secrets.ts`):
 *
 * 1. agent tool visibility — a tool wholly denied for the calling agent is
 *    dropped from the callable set (the tool's own `permission.assert` inside its
 *    handler stays as the second layer, and remains the only layer for
 *    per-resource denies);
 * 2. `restoreInput` — placeholders in the nested input become real values (the
 *    same function, read-only-tool skip included, that
 *    `opencode-secrets`' `execute.before` hook runs);
 * 3. input decoding against the tool's own schema when it is an Effect schema;
 * 4. raw `execute` with `codemode: true`, the parent call id and the forwarded
 *    abort signal, exactly like core's nested runner;
 * 5. `scrubValue` on the nested result *and* on the error text, so a script never
 *    sees a registered secret (and cannot derive a prefix from one);
 * 6. head+tail truncation of the text, and the same 50 KiB cap on the structured
 *    `output`/`metadata`, because core's message-layer cap applies to the outer
 *    call only.
 *
 * Fail closed: without the secrets bridge there is no scrubbing on the way into
 * the sandbox, so nested calls are refused (`requireSecretsBridge`, default on).
 * What this still cannot do: run other plugins' `execute.before`/`execute.after`
 * hooks, normalize images (file content items are dropped with a note), or read
 * the session's effective permission ruleset — agent-level rules are used, and
 * per-resource denies are enforced by each tool's own assert.
 */
import { Schema } from "effect";
import { getSecretsBridge, type SecretsBridge } from "./secrets.ts";

/** The subset of `Tool.Info` the bridge uses. */
export interface NestedTool {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly input?: unknown;
	readonly options?: { readonly codemode?: unknown; readonly namespace?: unknown };
	readonly execute: (input: unknown, context: NestedToolContext) => Promise<NestedToolResult>;
}

/** The calling tool's execute context, as core's nested runner forwards it. */
export interface CallingToolContext {
	readonly sessionID: string;
	readonly agent: string;
	readonly messageID: string;
	readonly id: string;
	readonly signal?: AbortSignal;
}

/** The context core hands a promise tool; `codemode` marks a nested call. */
export interface NestedToolContext extends CallingToolContext {
	readonly signal: AbortSignal;
	readonly progress: (update: Record<string, unknown>) => Promise<void>;
	readonly codemode: true;
}

export interface NestedToolResult {
	readonly output?: unknown;
	readonly content?:
		| string
		| ReadonlyArray<{ type: string; text?: string; mime?: string; uri?: string; name?: string }>;
	readonly metadata?: Record<string, unknown>;
}

/** A rule from `Agent.Info.permissions`; the order is the config order, last match wins. */
export interface PermissionRule {
	readonly action: string;
	readonly resource: string;
	readonly effect: "allow" | "deny" | "ask";
}

/** What a script's `await tools.x()` resolves to. */
export interface NestedResult {
	text: string;
	details?: { output?: unknown; metadata?: Record<string, unknown> };
	isError: boolean;
}

export interface ToolBridgeOptions {
	/** Refuse every nested call when the secrets bridge is missing. Default true. */
	requireSecretsBridge?: boolean;
	/** Explicit bridge, for tests; defaults to the one published on `globalThis`. */
	secrets?: SecretsBridge;
	/** Extra tool ids/names the script must not call. */
	exclude?: readonly string[];
	/** Explicit allowlist (intersection); for agents whose rules are unreadable. */
	allowedTools?: readonly string[];
	/** Hard cap on nested calls per script. Default 100. */
	maxCalls?: number;
}

export interface ToolBridge {
	/** Callable tool names, sorted. */
	readonly names: string[];
	/** Set when nested calls are refused; `names` is empty then. */
	readonly blockedReason?: string;
	/**
	 * Every callable tool as the model knows it (`id`, the effective name OpenCode shows the model),
	 * plus its raw `name` and input schema, for tool docs and `searchTools()`.
	 */
	readonly list: readonly { id: string; name: string; description: string; input: unknown }[];
	call(name: string, input: unknown): Promise<NestedResult>;
}

/**
 * Tools a script must never call: the sandbox tools themselves (recursion), the
 * workflow tool (it starts sessions, not tool work) and `subagent`.
 */
export const ALWAYS_EXCLUDED: readonly string[] = ["execute", "code", "workflow", "subagent"];

/** Whether the last universal rule for a tool is a deny. */
export function whollyDenied(
	tool: Pick<NestedTool, "id" | "name">,
	permissions: readonly PermissionRule[],
): boolean {
	let effect: PermissionRule["effect"] | undefined;
	for (const rule of permissions) {
		const matchesAction =
			rule.action === "*" || rule.action === tool.name || rule.action === tool.id;
		// Only a rule that covers every resource says anything about the tool's visibility; a
		// narrower rule is enforced by the tool's own assert at call time.
		if (!matchesAction || (rule.resource !== "*" && rule.resource !== "**")) continue;
		effect = rule.effect;
	}
	return effect === "deny";
}

/** Applies the exclusion, allowlist and agent-visibility filters, in that order. */
export function selectTools(
	tools: readonly NestedTool[],
	options: {
		exclude?: readonly string[];
		allowedTools?: readonly string[];
		agentPermissions?: readonly PermissionRule[];
	} = {},
): NestedTool[] {
	const excluded = new Set([...ALWAYS_EXCLUDED, ...(options.exclude ?? [])]);
	const allowed = options.allowedTools === undefined ? undefined : new Set(options.allowedTools);
	const permissions = options.agentPermissions ?? [];
	const out: NestedTool[] = [];
	const seen = new Set<string>();
	for (const tool of tools) {
		if (excluded.has(tool.id) || excluded.has(tool.name)) continue;
		if (allowed !== undefined && !allowed.has(tool.name) && !allowed.has(tool.id)) continue;
		if (whollyDenied(tool, permissions)) continue;
		const key = tool.name;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(tool);
	}
	return out;
}

const MAX_RESULT_CHARS = 50 * 1024;
const HEAD_CHARS = 30 * 1024;
const TAIL_CHARS = 20 * 1024;

/** Head+tail cap: core truncates the outer call, not nested results. */
export function truncate(text: string): { text: string; truncated: boolean } {
	if (text.length <= MAX_RESULT_CHARS) return { text, truncated: false };
	const omitted = text.length - HEAD_CHARS - TAIL_CHARS;
	return {
		text: `${text.slice(0, HEAD_CHARS)}\n… ${omitted} chars of nested output omitted (nested calls are truncated at ${MAX_RESULT_CHARS / 1024} KiB) …\n${text.slice(-TAIL_CHARS)}`,
		truncated: true,
	};
}

/** JSON length of a value, or `Infinity` when it cannot be serialized. */
function jsonSize(value: unknown): number {
	try {
		return JSON.stringify(value)?.length ?? 0;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

function omitted(what: string, size: number): string {
	const amount = Number.isFinite(size) ? `${size} chars of JSON` : "unserializable data";
	return `[${what} omitted: ${amount}, over the ${MAX_RESULT_CHARS / 1024} KiB nested result cap]`;
}

/**
 * Caps the structured half of a nested result the way `truncate` caps its text. `details.output` is
 * the tool's own `output` field, so it can be far larger than the rendered text and must not cross
 * the boundary uncapped; `metadata` goes first so an oversized `output` never evicts it silently.
 */
export function capDetails(
	details: { output?: unknown; metadata?: Record<string, unknown> } | undefined,
): { output?: unknown; metadata?: Record<string, unknown> } | undefined {
	if (details === undefined) return undefined;
	if (jsonSize(details) <= MAX_RESULT_CHARS) return details;
	let remaining = MAX_RESULT_CHARS;
	const capped: { output?: unknown; metadata?: Record<string, unknown> } = {};
	if (details.metadata !== undefined) {
		const size = jsonSize(details.metadata);
		if (size <= remaining) {
			capped.metadata = details.metadata;
			remaining -= size;
		} else {
			const note = { truncated: omitted("structured metadata", size) };
			capped.metadata = note;
			remaining -= jsonSize(note);
		}
	}
	if (details.output !== undefined) {
		const size = jsonSize(details.output);
		capped.output = size <= remaining ? details.output : omitted("structured output", size);
	}
	return capped;
}

/** Flattens a tool result into text plus the structured parts a script can read. */
export function renderResult(result: NestedToolResult): {
	text: string;
	details?: { output?: unknown; metadata?: Record<string, unknown> };
} {
	const parts: string[] = [];
	const notes: string[] = [];
	if (typeof result.content === "string") parts.push(result.content);
	else if (Array.isArray(result.content)) {
		let files = 0;
		for (const item of result.content) {
			if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
			else if (item?.type === "file") files++;
		}
		if (files > 0) {
			notes.push(
				`[${files} attached file${files === 1 ? "" : "s"} omitted: nested calls skip image normalization]`,
			);
		}
	}
	if (parts.length === 0 && result.output !== undefined)
		parts.push(JSON.stringify(result.output, null, 2));
	const details =
		result.output === undefined && result.metadata === undefined
			? undefined
			: {
					...(result.output === undefined ? {} : { output: result.output }),
					...(result.metadata === undefined ? {} : { metadata: result.metadata }),
				};
	return { text: [...parts, ...notes].join("\n"), ...(details === undefined ? {} : { details }) };
}

/** Decodes a nested call's input the way core does, when the schema allows it. */
export function decodeInput(
	tool: NestedTool,
	input: unknown,
): { ok: true; value: unknown } | { ok: false; message: string } {
	const schema = tool.input as { "~standard"?: unknown };
	try {
		if (Schema.isSchema(schema as never)) {
			return { ok: true, value: Schema.decodeUnknownSync(schema as never)(input) };
		}
	} catch (error) {
		return {
			ok: false,
			message: `Invalid arguments for tool "${tool.name}": ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	// Raw JSON Schema (plugin tools) and Standard Schema: core converts these through a private
	// codec, so the handler receives the raw object.
	return { ok: true, value: input };
}

function failure(message: string): NestedResult {
	return { text: truncate(message).text, isError: true };
}

function messageOf(error: unknown): string {
	if (error !== null && typeof error === "object" && "message" in error) {
		return String((error as { message: unknown }).message);
	}
	return String(error);
}

/**
 * Core's permission denial, as the direct tool path shows it to the model
 * (`Permission denied: <action>`). A tool handler that maps its failures to a
 * generic message ("Unable to execute command: …") wraps the denial in its own
 * `Tool.Error` (`{ message, error }`), so the denial has to be found in the
 * wrapper chain or the script only sees the generic text.
 */
function permissionDenial(error: unknown): string | undefined {
	let value = error;
	for (let depth = 0; value !== null && typeof value === "object" && depth < 5; depth++) {
		const candidate = value as {
			_tag?: unknown;
			permission?: unknown;
			reason?: unknown;
			error?: unknown;
			cause?: unknown;
		};
		if (candidate._tag === "Permission.BlockedError") {
			if (typeof candidate.reason === "string" && candidate.reason.length > 0)
				return candidate.reason;
			return typeof candidate.permission === "string"
				? `Permission denied: ${candidate.permission}`
				: "Permission denied";
		}
		value = candidate.error ?? candidate.cause;
	}
	return undefined;
}

export function createToolBridge(input: {
	tools: readonly NestedTool[];
	call: CallingToolContext;
	agentPermissions?: readonly PermissionRule[];
	options?: ToolBridgeOptions;
}): ToolBridge {
	const options = input.options ?? {};
	const secrets = options.secrets ?? getSecretsBridge();
	const blockedReason =
		options.requireSecretsBridge === false
			? undefined
			: secrets === undefined
				? "Nested tool calls are refused: opencode-secrets is not loaded, so its secrets bridge is missing and a script could see real secret values. Load opencode-secrets (or set requireSecretsBridge: false to accept that risk)."
				: undefined;
	const tools =
		blockedReason === undefined
			? selectTools(input.tools, { ...options, agentPermissions: input.agentPermissions })
			: [];
	const byName = new Map<string, NestedTool>();
	for (const tool of tools) {
		byName.set(tool.name, tool);
		byName.set(tool.id, tool);
	}
	// Tools that exist but were filtered out, so a script calling one gets the reason instead of a typo.
	const filtered = new Set<string>();
	for (const tool of input.tools) {
		if (byName.has(tool.name) || byName.has(tool.id)) continue;
		filtered.add(tool.name);
		filtered.add(tool.id);
	}
	const names = [...new Set(tools.map((tool) => tool.name))].sort();
	const maxCalls = options.maxCalls ?? 100;
	let used = 0;

	/**
	 * Scrubs bridge-generated text before the script sees it. A decode error is built from the
	 * restored input, so a schema whose message echoes the received value would otherwise hand the
	 * script a real secret. Failing to scrub hides the text instead of returning it unscrubbed.
	 */
	const scrubMessage = (message: string): string => {
		if (secrets === undefined) return message;
		try {
			const scrubbed = secrets.scrubValue(message);
			return typeof scrubbed === "string"
				? scrubbed
				: "(message withheld: the secrets bridge did not return text)";
		} catch {
			return "(message withheld: the secrets bridge could not scrub it)";
		}
	};

	const list = [...new Map(tools.map((tool) => [tool.name, tool])).values()]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((tool) => ({
			id: tool.id,
			name: tool.name,
			description: tool.description ?? "",
			input: tool.input ?? {},
		}));

	return {
		names,
		...(blockedReason === undefined ? {} : { blockedReason }),
		list,
		async call(name, rawInput) {
			if (blockedReason !== undefined) return failure(blockedReason);
			const tool = byName.get(name);
			if (tool === undefined) {
				if (filtered.has(name)) {
					return failure(
						`Tool "${name}" is not available to this agent: its permission rules deny it, or scripts may not call it`,
					);
				}
				const available = names.length === 0 ? "(none)" : names.join(", ");
				return failure(`Unknown tool "${name}". Available: ${available}`);
			}
			if (++used > maxCalls) return failure(`Nested tool-call budget (${maxCalls}) exhausted`);

			const nestedInput = rawInput === undefined ? {} : rawInput;
			let restored: unknown = nestedInput;
			if (secrets !== undefined) {
				try {
					restored = secrets.restoreInput(tool.name, nestedInput);
				} catch (error) {
					// Never run a tool on placeholders: a write or a shell command would persist the
					// placeholder instead of the value.
					return failure(
						scrubMessage(
							`Secrets bridge could not restore the arguments for "${name}": ${messageOf(error)}`,
						),
					);
				}
			}
			const decoded = decodeInput(tool, restored);
			if (!decoded.ok) return failure(scrubMessage(decoded.message));

			// `codemode: true` and the parent call id are what core's nested runner sets; tools read
			// them (e.g. `read` skips prompt-oriented truncation) and permission prompts attribute to
			// the outer call.
			const context: NestedToolContext = {
				sessionID: input.call.sessionID,
				agent: input.call.agent,
				messageID: input.call.messageID,
				id: input.call.id,
				signal: input.call.signal ?? new AbortController().signal,
				progress: async () => {},
				codemode: true,
			};
			let rendered: { text: string; details?: NestedResult["details"] };
			let isError = false;
			try {
				rendered = renderResult((await tool.execute(decoded.value, context)) ?? {});
			} catch (error) {
				// A permission denial reads the same here as in the direct tool path, even when the
				// tool replaced its own failure message with a generic one.
				rendered = { text: permissionDenial(error) ?? messageOf(error) };
				isError = true;
			}

			let scrubbed: unknown = rendered;
			if (secrets !== undefined) {
				try {
					scrubbed = secrets.scrubValue(rendered);
				} catch (error) {
					// Unscrubbed text must never reach the script.
					return failure(
						`Secrets bridge could not scrub the result of "${name}": ${messageOf(error)}`,
					);
				}
			}
			const safe = (scrubbed ?? {}) as { text?: unknown; details?: NestedResult["details"] };
			// A bridge that returns something other than rendered text fails the call: `rendered.text`
			// still holds the unscrubbed result.
			if (typeof safe.text !== "string") {
				return failure(
					`Tool "${name}" returned a result the secrets bridge did not scrub into text; the call was refused`,
				);
			}
			const details = capDetails(safe.details);
			return {
				text: truncate(safe.text).text,
				...(details === undefined ? {} : { details }),
				isError,
			};
		},
	};
}
