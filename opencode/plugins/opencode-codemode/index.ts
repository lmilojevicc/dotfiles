/**
 * opencode-codemode — the `code` tool: JavaScript in a QuickJS (wasm) worker
 * that calls other OpenCode tools.
 *
 * The model writes raw JavaScript; it runs as the body of an async function in a
 * fresh VM (no Node, file system, network or timers), and only the script's
 * output reaches the model. Nested calls go through `./sandbox/tools.ts`, which
 * filters the tools by the calling agent's rules and restores/scrubs secrets with
 * the bridge `opencode-secrets` publishes — OpenCode 2.4.2 has no public pipeline
 * entry point, so those two hook operations are rebuilt here. Without that bridge
 * nested calls are refused (see `requireSecretsBridge`).
 *
 * Pi parity: `{ code }` input, `tools.<name>()`, `console.log`, `return`,
 * `store`/`load`, `searchTools()`; a token-budgeted description of the callable
 * tools; and 10K-token output with head+tail truncation and the full text spilled
 * to a temp file.
 *
 * Options (`plugins[].options`):
 * - `enabled` (default true)
 * - `debug` (default false): append hook/timing diagnostics to the tool result
 * - `timeoutMs` (default 60000): script deadline, compute time only
 * - `hardTimeoutMs` (default `timeoutMs × 3`): wall-clock cap, host waits included
 * - `memoryLimitMb` (default 256), `maxCalls` (default 100), `maxOutputKb` (default 1024)
 * - `maxOutputTokens` (default 10000), `inlineBudgetTokens` (default 3000)
 * - `requireSecretsBridge` (default true): refuse nested calls without opencode-secrets
 * - `allowedTools`: explicit allowlist instead of the agent's permission rules
 */
import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import {
	CODE_TOOL,
	MAX_OUTPUT_TOKENS,
	buildCodeDescription,
	describeTool,
	renderOutput,
	type ToolDoc,
} from "./code.ts";
import { DEFAULT_SEARCH_LIMIT, rankTools } from "./search.ts";
import { createSandbox, type SandboxFunction } from "./sandbox/index.ts";
import {
	createToolBridge,
	selectTools,
	whollyDenied,
	type NestedTool,
	type PermissionRule,
} from "./sandbox/tools.ts";

interface Options {
	enabled?: boolean;
	debug?: boolean;
	timeoutMs?: number;
	hardTimeoutMs?: number;
	memoryLimitMb?: number;
	maxCalls?: number;
	maxOutputKb?: number;
	maxOutputTokens?: number;
	inlineBudgetTokens?: number;
	requireSecretsBridge?: boolean;
	allowedTools?: string[];
}

type Context = Plugin.Context;
type Invocation = Pick<ToolContext, "sessionID" | "agent" | "messageID" | "id" | "signal">;

const DEFAULTS = {
	timeoutMs: 60_000,
	memoryLimitMb: 256,
	maxCalls: 100,
	maxOutputKb: 1024,
};

/** Storage key prefix for the per-session `store`/`load` map (namespace comes from OpenCode). */
const STORE_PREFIX = "codemode-store/";
const storeKey = (sessionID: string) => `${STORE_PREFIX}${sessionID}`;

/**
 * The calling agent's permission rules, or `undefined` when they cannot be read. A run must not
 * proceed with a visibility filter that knows only `ALWAYS_EXCLUDED`, so an unreadable agent (or one
 * missing from the list) fails closed in `execute` instead of falling back to each tool's own assert.
 */
async function agentPermissions(
	ctx: Context,
	agentId: string,
): Promise<readonly PermissionRule[] | undefined> {
	try {
		const listed = await ctx.agent.list();
		const agent = listed.data.find((entry) => entry.id === agentId);
		if (agent !== undefined) return (agent.permissions ?? []) as readonly PermissionRule[];
		console.error(
			`[opencode-codemode] agent "${agentId}" is not in ctx.agent.list(); refusing nested calls`,
		);
		return undefined;
	} catch (error) {
		console.error(`[opencode-codemode] could not read the agent list: ${String(error)}`);
		return undefined;
	}
}

/**
 * What one run changed in the session store. Two `code` calls OpenCode runs in parallel each start
 * from the same map, so writing a whole map back loses the other run's keys; only these are applied.
 */
interface StoreDelta {
	readonly set: Record<string, unknown>;
	readonly removed: string[];
}

export function storeDelta(
	before: Record<string, unknown>,
	after: Record<string, unknown>,
): StoreDelta {
	const set: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(after)) {
		const changed =
			!Object.hasOwn(before, key) || JSON.stringify(before[key]) !== JSON.stringify(value);
		if (changed) set[key] = value;
	}
	const removed = Object.keys(before).filter((key) => !Object.hasOwn(after, key));
	return { set, removed };
}

/** Per-session store writes, chained so one run's read-modify-write cannot interleave another's. */
const storeWrites = new Map<string, Promise<unknown>>();

function serializedStoreWrite<T>(sessionID: string, action: () => Promise<T>): Promise<T> {
	const previous = storeWrites.get(sessionID) ?? Promise.resolve();
	const next = previous.then(action, action);
	const done = () => {
		if (storeWrites.get(sessionID) === next) storeWrites.delete(sessionID);
	};
	void next.then(done, done);
	storeWrites.set(sessionID, next);
	return next;
}

/**
 * The description documents each tool under the id OpenCode shows the model
 * (`opencode_worktree_create`, `pi-web-access_web_search`); the bridge accepts that id and the
 * tool's own name.
 */
function documentTools(tools: readonly NestedTool[]): ToolDoc[] {
	return tools.map((tool) => ({
		name: tool.id,
		description: tool.description ?? "",
		input: tool.input,
	}));
}

/** The script's `store`/`load` map for this session, or `{}` when unreadable. */
async function loadStore(ctx: Context, sessionID: string): Promise<Record<string, unknown>> {
	try {
		const stored = await ctx.storage.get(storeKey(sessionID));
		if (stored !== null && typeof stored === "object" && !Array.isArray(stored)) {
			return stored as Record<string, unknown>;
		}
	} catch (error) {
		// A broken store must not cost the script its run; it starts empty and the result says so.
		console.error(`[opencode-codemode] could not read the script store: ${String(error)}`);
	}
	return {};
}

/** Keeps a successful script's store; a failure is reported in the result, never thrown. */
async function saveStore(
	ctx: Context,
	sessionID: string,
	store: Record<string, unknown>,
): Promise<boolean> {
	try {
		await ctx.storage.set(storeKey(sessionID), store as never);
		return true;
	} catch (error) {
		console.error(`[opencode-codemode] could not save the script store: ${String(error)}`);
		return false;
	}
}

/**
 * Applies one run's changes to the session store: the current map is re-read under the session's
 * write lock, so a parallel `code` call's keys survive, and only the keys this run touched are
 * written, so it cannot resurrect a value another run deleted or deleted one it added.
 */
async function mergeStore(
	ctx: Context,
	sessionID: string,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
): Promise<boolean> {
	const delta = storeDelta(before, after);
	return serializedStoreWrite(sessionID, async () => {
		const merged = { ...(await loadStore(ctx, sessionID)) };
		for (const key of delta.removed) delete merged[key];
		Object.assign(merged, delta.set);
		return saveStore(ctx, sessionID, merged);
	});
}

function searchArguments(args: unknown): { query: string; limit: number } {
	if (typeof args === "string") return { query: args, limit: DEFAULT_SEARCH_LIMIT };
	const bag = (args ?? {}) as { query?: unknown; limit?: unknown };
	if (typeof bag.query !== "string") throw new Error('searchTools("query") needs a query string');
	const limit = bag.limit === undefined ? DEFAULT_SEARCH_LIMIT : bag.limit;
	if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
		throw new Error("searchTools(): limit must be a positive integer");
	}
	return { query: bag.query, limit };
}

const plugin: Plugin.Plugin = {
	id: "opencode-codemode",
	async setup(ctx: Context) {
		const options = (ctx.options ?? {}) as Options;
		if (options.enabled === false) return;

		const debug = options.debug === true;
		const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
		const memoryLimitBytes = (options.memoryLimitMb ?? DEFAULTS.memoryLimitMb) * 1024 * 1024;
		const maxOutputBytes = (options.maxOutputKb ?? DEFAULTS.maxOutputKb) * 1024;
		const maxCalls = options.maxCalls ?? DEFAULTS.maxCalls;
		const maxOutputTokens = options.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
		const inlineBudgetChars = (options.inlineBudgetTokens ?? 3_000) * 4;

		// The description is static (OpenCode has no per-request tool description), so it lists the
		// tools registered before this plugin loads. Tools registered later stay callable and are
		// found with `searchTools()`; per-agent permission filtering happens at call time.
		const registered = (await ctx.tool.list()) as readonly NestedTool[];
		// `id` is the name OpenCode shows the model (`opencode_worktree_create`, `pi-web-access_web_search`);
		// `name` is the tool's own, and the bridge accepts both.
		const described = selectTools(registered, { exclude: [CODE_TOOL] });
		const description = buildCodeDescription(
			documentTools(described).sort((a, b) => a.name.localeCompare(b.name)),
			{ maxChars: inlineBudgetChars },
		);

		/**
		 * Setup runs before OpenCode has merged each agent's config rules into `agent.list()` and before
		 * plugins that load later (fff, MCP servers) register their tools, so the description above is
		 * incomplete. The first `code` call rebuilds it once with both available and re-registers it, so
		 * every later request in this process lists exactly what scripts may call.
		 */
		let descriptionRefreshed = false;
		const refreshDescription = async () => {
			if (descriptionRefreshed) return;
			descriptionRefreshed = true;
			try {
				const tools = selectTools((await ctx.tool.list()) as readonly NestedTool[], {
					exclude: [CODE_TOOL],
				});
				const agents = (await ctx.agent.list()).data;
				const visible =
					agents.length === 0
						? tools
						: tools.filter((tool) =>
								agents.some(
									(agent) =>
										!whollyDenied(tool, (agent.permissions ?? []) as readonly PermissionRule[]),
								),
							);
				// The tools OpenCode showed the model at setup go first: a later plugin can add dozens of
				// namespace members (browser actions, MCP tools) that would otherwise push `read` and
				// `grep` out of the budget.
				// Budget order: the tools OpenCode showed the model at setup, then the plain tools later
				// plugins add (`ffgrep`, `fffind`), then namespace members (browser actions, MCP tools),
				// which a later plugin can add by the dozen. Without the ranking they would push `read`
				// and `grep` out of the budget.
				const known = new Set(described.map((tool) => tool.id));
				const rank = (tool: NestedTool) =>
					known.has(tool.id) ? 0 : tool.options?.namespace === undefined ? 1 : 2;
				const ordered = [...visible].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
				const refreshed = buildCodeDescription(documentTools(ordered), {
					maxChars: inlineBudgetChars,
				});
				await ctx.tool.transform((editor) => {
					editor.update(CODE_TOOL, (tool) => {
						tool.description = refreshed;
					});
				});
			} catch (error) {
				console.error(
					`[opencode-codemode] could not refresh the tool description: ${String(error)}`,
				);
			}
		};

		// OpenCode swallows a plugin's stdout/stderr (neither the CLI's stderr nor the log file keeps
		// them), so hook evidence travels in the tool result when `debug` is on.
		const hookLog: string[] = [];
		if (debug) {
			const record = (phase: string) => (event: { tool: string; codemode: boolean }) => {
				hookLog.push(`${phase}:${event.tool}:codemode=${event.codemode}`);
			};
			await ctx.tool.hook("execute.before", record("execute.before"));
			await ctx.tool.hook("execute.after", record("execute.after"));
		}

		await ctx.tool.transform((editor) => {
			editor.add({
				name: CODE_TOOL,
				// Direct tool: never exposed inside OpenCode's own Code Mode (`execute`).
				options: { codemode: false },
				description,
				input: {
					type: "object",
					properties: {
						code: {
							type: "string",
							description: "Raw JavaScript source. Runs as an async function body.",
						},
					},
					required: ["code"],
					additionalProperties: false,
				},
				execute: async (input: unknown, call: ToolContext) => {
					const args = (input ?? {}) as { code?: unknown };
					if (typeof args.code !== "string" || args.code.trim() === "") {
						throw new Error("`code` must be a non-empty JavaScript string.");
					}
					await refreshDescription();
					const invocation: Invocation = {
						sessionID: call.sessionID,
						agent: call.agent,
						messageID: call.messageID,
						id: call.id,
						signal: call.signal,
					};
					const tools = (await ctx.tool.list()) as readonly NestedTool[];
					const permissions = await agentPermissions(ctx, call.agent);
					if (permissions === undefined) {
						throw new Error(
							`The \`code\` tool cannot read agent "${call.agent}" and its permission rules, so it will not run a script that could call a tool the agent may not use. Call the tool directly, or retry once the agent list is readable.`,
						);
					}
					const bridge = createToolBridge({
						tools,
						call: invocation,
						agentPermissions: permissions,
						options: {
							exclude: [CODE_TOOL],
							maxCalls,
							allowedTools: options.allowedTools,
							requireSecretsBridge: options.requireSecretsBridge,
						},
					});

					const callable = bridge.list.map((entry) => describeTool({ ...entry, name: entry.id }));
					const functions: Record<string, SandboxFunction> = {};
					for (const entry of bridge.list) {
						functions[entry.id] = async (nestedArgs) => {
							const result = await bridge.call(entry.id, nestedArgs);
							// The sandbox turns a thrown error into a rejected promise for the script.
							if (result.isError) throw new Error(result.text);
							return { text: result.text, ...result.details };
						};
					}
					functions.searchTools = async (searchArgs) => {
						const { query, limit } = searchArguments(searchArgs);
						const ranked = rankTools(
							query,
							callable.map((entry) => ({ name: entry.name, description: entry.description })),
							limit,
						);
						const byName = new Map(callable.map((entry) => [entry.name, entry]));
						return ranked
							.map((entry) => byName.get(entry.name))
							.filter((entry) => entry !== undefined);
					};

					const store = await loadStore(ctx, call.sessionID);
					const sandbox = createSandbox({
						functions,
						globals: ["searchTools"],
						timeoutMs,
						hardTimeoutMs: options.hardTimeoutMs ?? timeoutMs * 3,
						memoryLimitBytes,
						maxOutputBytes,
						store,
					});
					const result = await sandbox.run(args.code, { signal: call.signal });
					const storeSaved =
						result.ok && result.store !== undefined
							? await mergeStore(ctx, call.sessionID, store, result.store)
							: true;

					const rendered = renderOutput(result, { maxTokens: maxOutputTokens });
					const extra: string[] = [];
					if (bridge.blockedReason !== undefined) extra.push(`[bridge] ${bridge.blockedReason}`);
					if (!storeSaved)
						extra.push("[store] the script store could not be saved for the next call");
					if (debug) {
						extra.push(
							`[timing] queue=${result.timings.queueMs.toFixed(1)}ms wall=${result.timings.wallMs.toFixed(1)}ms`,
							`[hooks] ${hookLog.length === 0 ? "none" : [...new Set(hookLog)].join(", ")}`,
							`[tools] ${bridge.list.length}: ${bridge.list
								.slice(0, 40)
								.map((entry) => entry.id)
								.join(", ")}`,
						);
						hookLog.length = 0;
					}
					const text = extra.length === 0 ? rendered.text : [rendered.text, ...extra].join("\n");
					// Nested results are never shown, and a failed script is an error result: Pi marks it
					// `isError`, which OpenCode expresses by throwing (the partial output stays in the text).
					if (!result.ok) throw new Error(text);
					return {
						content: text,
						metadata: {
							calls: result.calls,
							timings: result.timings,
							toolCount: bridge.names.length,
							...(rendered.fullOutputPath === undefined
								? {}
								: { fullOutputPath: rendered.fullOutputPath }),
							...(!storeSaved ? { storeSaved: false } : {}),
						},
					};
				},
			});
		});
	},
};

export default plugin;
