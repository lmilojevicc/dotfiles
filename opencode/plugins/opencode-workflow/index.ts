/**
 * opencode-workflow — Pi-subagents-style workflows for OpenCode (v2), as one native `workflow` tool.
 *
 * `{ chain: Step[] }` runs the steps one after another, each child seeing the earlier outputs;
 * `{ tasks: Step[] }` runs them in parallel (at most `concurrency` at once). `Step = { key, agent, task, label? }`.
 *
 * Every step is a real child session (`parentID` = the calling session), so it shows up in
 * OpenCode's Subagents tab and the mini TUI tracker with drill-down and per-child interrupt.
 *
 * Behaviour:
 * - Blocking: the call waits for every child and returns their final texts plus a
 *   `<workflow-index>` trailer (child sessionID → reported state). The server still posts its own
 *   `<background-result kind="subagent">` notice per idle child; the `context` hook reads the
 *   trailer from the transcript and replaces the first matching notice per child (same state)
 *   with a one-line stub (blocking-with-dedupe). No plugin state is needed for that, so it
 *   survives restarts. A notice with another state (the child kept running after the tool gave
 *   up on it) passes through, so its output is not lost.
 * - User stop: running children are interrupted, the result says the user stopped the workflow,
 *   and the cancelled children's notices, which wake the parent again, are stubbed with an
 *   end-your-turn note while the hook interrupts that wake-up request.
 * - Recursion guard: `workflow` is hidden in every child session (OpenCode's subagent depth limit
 *   only covers its built-in tool) and refused if called there anyway.
 * - Only non-primary agents run. The description lists visible subagents the calling agent's
 *   rules do not deny for `subagent`/`workflow`, as the built-in subagent tool does.
 * - Permission: `workflow` with the step agents as resources, then `subagent` per step agent, so
 *   the rules that govern the built-in subagent tool apply here too.
 *
 * Options (`plugins[].options`): enabled (default true), maxSteps (default 16), concurrency
 * (default 4), timeoutMs (per step; default none), interruptGraceMs (default 5000).
 */
import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { createSandbox } from "../opencode-codemode/sandbox/index.ts";
import {
	CHILD_PREAMBLE,
	DEFAULT_MAX_STEPS,
	InputError,
	agentSpec,
	childTitle,
	dedupeStub,
	evaluate,
	formatResults,
	formatScriptResult,
	lastAssistantText,
	mapLimited,
	parseIndex,
	renderChainTask,
	renderScriptValue,
	validate,
	type Plan,
	type Step,
	type StepResult,
	type StepStatus,
} from "./lib.ts";

export const TOOL = "workflow";
export const ACTION = "workflow";
export const SUBAGENT_ACTION = "subagent";
export const DEFAULT_CONCURRENCY = 4;
/** How long to wait for an interrupted child to settle before reporting it anyway. */
export const INTERRUPT_GRACE_MS = 5_000;
/** A script's own deadline (compute time only, paused while it waits on an agent). */
export const DEFAULT_SCRIPT_TIMEOUT_MS = 60_000;
/** Wall-clock cap for a script when `timeoutMs` is not set: the deadline may pause, the cap may not. */
export const SCRIPT_HARD_CAP_FACTOR = 3;
/** Byte cap on a script's `log()` output, mirroring the sandbox's console cap (1 MiB). */
export const SCRIPT_LOG_MAX_BYTES = 1024 * 1024;
/**
 * Cap on `log()` calls. Every call is a host round trip that pauses the compute deadline, so a
 * `while (true) log(…)` loop never ends on its own; past this many calls `log()` rejects.
 */
export const SCRIPT_LOG_MAX_CALLS = 10_000;
/** Upper bound on the session-to-parent cache. */
export const PARENT_CACHE_LIMIT = 1_000;

export interface Options {
	enabled?: boolean;
	maxSteps?: number;
	concurrency?: number;
	timeoutMs?: number;
	/** Script deadline in ms (compute time only, paused while the script waits on an agent). */
	scriptTimeoutMs?: number;
	interruptGraceMs?: number;
}

type Context = Plugin.Context;
type Invocation = Pick<ToolContext, "sessionID" | "agent" | "messageID" | "id"> &
	Partial<Pick<ToolContext, "signal" | "progress">>;
type HookKind = "context" | "compaction" | "generate";
type Agent = Awaited<ReturnType<Context["agent"]["list"]>>["data"][number];

const stepSchema = {
	type: "object",
	properties: {
		key: { type: "string", description: "Unique step id (letters, digits, _ . -)" },
		agent: { type: "string", description: "Subagent to run this step" },
		task: {
			type: "string",
			description:
				"Full instructions for the child; it starts with fresh context. In a chain, {previous} is replaced by the previous step's output.",
		},
		label: { type: "string", description: "Short display label for the child session" },
	},
	required: ["key", "agent", "task"],
	additionalProperties: false,
} as const;

export function description(maxSteps: number, concurrency = DEFAULT_CONCURRENCY): string {
	return [
		"Run several subagents as one workflow, each step in its own child session, and wait for all of them.",
		"Pass exactly one of: `chain` — steps run in order, a step starts after the previous one finished, and each step's task gets the earlier outputs (`{previous}` inserts only the last one); or `tasks` — independent steps run in parallel.",
		`Up to ${maxSteps} steps. The call returns every step's final text, status and sessionID; a failed chain step stops the chain.`,
		`Or \`script\` — JavaScript in a sandbox: \`await agent({ agent, task, label? })\` → \`{ text, sessionID, ok }\`, \`await parallel([{ agent, task }, …])\` (up to ${concurrency} at once), \`log(text)\`, top-level \`await\`. The result carries each step's text, the log and the script's \`return\` value, and the ${maxSteps}-step limit counts across the whole script. No tool calls, no I/O, no timers; use \`chain\`/\`tasks\` unless a step's task must depend on an earlier result. Example: \`const scan = await agent({ agent: "researcher", task: "list the failing tests" }); if (scan.ok) await agent({ agent: "worker", task: "fix: " + scan.text }); return "done";\``,
		"For one background child use `subagent` instead.",
	].join("\n");
}

export const inputSchema = (maxSteps: number) => ({
	type: "object" as const,
	properties: {
		chain: {
			type: "array" as const,
			items: stepSchema,
			minItems: 1,
			maxItems: maxSteps,
			description: "Sequential steps",
		},
		tasks: {
			type: "array" as const,
			items: stepSchema,
			minItems: 1,
			maxItems: maxSteps,
			description: "Parallel steps",
		},
		script: {
			type: "string" as const,
			description:
				"JavaScript run as an async function body; call `await agent({ agent, task, label? })`, `await parallel([…])` and `log(text)`, and return what the model should see",
		},
	},
	additionalProperties: false,
});

const positive = (value: unknown, fallback: number | undefined) =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

const sleep = (ms: number) =>
	new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms));

interface Notice {
	childID: string;
	state: string;
}

function noticeOf(message: unknown): Notice | undefined {
	const meta = (message as { metadata?: Record<string, unknown> } | undefined)?.metadata;
	if (meta?.source !== "subagent" || typeof meta.childID !== "string") return undefined;
	return {
		childID: meta.childID,
		state: typeof meta.state === "string" ? meta.state : "completed",
	};
}

/** Every string inside a tool-result value, joined; the result shape differs between providers. */
function strings(value: unknown, out: string[] = []): string[] {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const item of value) strings(item, out);
	else if (value && typeof value === "object")
		for (const item of Object.values(value)) strings(item, out);
	return out;
}

/** The workflow index trailers in a tool message, in order. */
function workflowResults(message: unknown) {
	const m = message as { role?: string; content?: unknown };
	if (m?.role !== "tool" || !Array.isArray(m.content)) return [];
	return m.content
		.filter((part: any) => part?.type === "tool-result" && part.name === TOOL)
		.map((part: any) => parseIndex(strings(part.result).join("\n")))
		.filter((index) => index !== undefined);
}

/** The plugin's behaviour, separate from registration so tests can drive it with a mock context. */
export function createWorkflow(ctx: Context, options: Options = {}) {
	const maxSteps = positive(options.maxSteps, DEFAULT_MAX_STEPS)!;
	const concurrency = positive(options.concurrency, DEFAULT_CONCURRENCY)!;
	const timeoutMs = positive(options.timeoutMs, undefined);
	const scriptTimeoutMs = positive(options.scriptTimeoutMs, DEFAULT_SCRIPT_TIMEOUT_MS)!;
	const graceMs = positive(options.interruptGraceMs, INTERRUPT_GRACE_MS)!;
	const parentOf = new Map<string, string | null>();
	/** Parent session → when its latest workflow call started, and when the user last stopped it. */
	const startedAt = new Map<string, number>();
	const stoppedAt = new Map<string, number>();
	const bounded = <V>(map: Map<string, V>, key: string, value: V) => {
		map.delete(key);
		map.set(key, value);
		while (map.size > PARENT_CACHE_LIMIT) map.delete(map.keys().next().value!);
	};
	/** Feed `session.execution.interrupted` events here (setup subscribes). */
	function interrupted(sessionID: string, reason: string) {
		if (reason === "user" && startedAt.has(sessionID)) bounded(stoppedAt, sessionID, Date.now());
	}
	const userStoppedSince = (sessionID: string) =>
		(stoppedAt.get(sessionID) ?? -1) >= (startedAt.get(sessionID) ?? Infinity);

	const remember = (sessionID: string, parent: string | null) =>
		bounded(parentOf, sessionID, parent);

	async function parentID(sessionID: string): Promise<string | null> {
		if (parentOf.has(sessionID)) return parentOf.get(sessionID)!;
		const info = await ctx.session.get({ sessionID });
		const parent = info?.parentID ?? null;
		remember(sessionID, parent);
		return parent;
	}

	const agentList = async (): Promise<Agent[]> => (await ctx.agent.list({}))?.data ?? [];

	const interrupt = (sessionID: string) =>
		Promise.resolve()
			.then(() => ctx.session.interrupt({ sessionID }))
			.catch(() => undefined);

	/** Shared by the `context`, `compaction` and `generate` hooks. */
	async function contextHook(event: SessionContext, kind: HookKind = "context") {
		if (await parentID(event.sessionID)) {
			// Recursion guard: children never see the workflow tool.
			delete event.tools[TOOL];
		} else if (event.tools[TOOL]) {
			const all = await agentList();
			const rules = all.find((agent) => agent.id === event.agent)?.permissions;
			const available = all
				.filter(
					(agent) =>
						agent.mode !== "primary" &&
						!agent.hidden &&
						evaluate(SUBAGENT_ACTION, agent.id, rules) !== "deny" &&
						evaluate(ACTION, agent.id, rules) !== "deny",
				)
				.toSorted((a, b) => a.id.localeCompare(b.id));
			if (available.length)
				event.tools[TOOL].description = [
					event.tools[TOOL].description,
					"",
					"Available subagents:",
					...available.map((agent) => `- ${agent.id}: ${agent.description ?? "no description"}`),
				].join("\n");
		}

		// Dedupe, from the transcript alone: a notice is stubbed when an earlier workflow result
		// reported that child with the same state, and only the first such notice per child.
		const results = event.messages.flatMap((message, index) =>
			workflowResults(message).map((result) => ({ index, ...result })),
		);
		const last = results.at(-1);
		// The trailer misses a stop that lands after the children were already interrupted; the
		// interrupt events this process saw since the last workflow started cover that case.
		const lastStopped = last !== undefined && (last.stopped || userStoppedSince(event.sessionID));
		const reported = new Map<string, { state: string; stopped: boolean }>();
		let next = 0;
		event.messages.forEach((message, index) => {
			while (next < results.length && results[next].index === index) {
				const result = results[next++];
				const stopped = result === last ? lastStopped : result.stopped;
				for (const [childID, state] of result.children) reported.set(childID, { state, stopped });
			}
			const notice = noticeOf(message);
			if (!notice) return;
			const entry = reported.get(notice.childID);
			if (!entry || entry.state !== notice.state) return;
			reported.delete(notice.childID);
			(message as { content: unknown }).content = [
				{ type: "text", text: dedupeStub(notice.childID, notice.state, entry.stopped) },
			];
		});

		// A user stop leaves cancelled children whose notices wake the parent again. When those
		// notices are all that happened since the stopped workflow, end that wake-up as well.
		if (kind === "context" && last && lastStopped) {
			const after = event.messages.slice(last.index + 1);
			if (
				after.length > 0 &&
				after.every((message) => {
					const notice = noticeOf(message);
					return notice !== undefined && last.children.has(notice.childID);
				})
			)
				void interrupt(event.sessionID);
		}
	}

	async function execute(input: unknown, call: Invocation) {
		let plan: Plan;
		try {
			plan = validate(input, maxSteps);
		} catch (error) {
			if (error instanceof InputError) throw new Error(error.message);
			throw error;
		}
		if (await parentID(call.sessionID))
			throw new Error(
				"workflow is not available inside a child session; finish your own task instead.",
			);

		const parent = await ctx.session.get({ sessionID: call.sessionID });
		const all = await agentList();
		const known = new Map(
			all.filter((agent) => agent.mode !== "primary").map((agent) => [agent.id, agent]),
		);
		const source = { type: "tool" as const, messageID: call.messageID, id: call.id };
		const subagentAssert = (agent: string) =>
			ctx.permission.assert({
				sessionID: call.sessionID,
				agent: call.agent,
				action: SUBAGENT_ACTION,
				resources: [agent],
				save: [agent],
				source,
			});
		const unknownAgentError = (agent: string) => {
			const primary = all.some((entry) => entry.id === agent);
			const names = [...known.values()]
				.filter((a) => !a.hidden)
				.map((a) => a.id)
				.join(", ");
			return primary
				? `Agent ${agent} is a primary agent and cannot run as a workflow step. Subagents: ${names}`
				: `Unknown subagent: ${agent}. Subagents: ${names}`;
		};

		// A script names its agents while it runs, so it asserts both actions per agent then (see
		// `agentStep`); chain/tasks validate and assert everything first.
		if (plan.mode !== "script") {
			for (const step of plan.steps) {
				if (!known.has(step.agent)) throw new Error(unknownAgentError(step.agent));
			}
			const agents = [...new Set(plan.steps.map((step) => step.agent))];
			await ctx.permission.assert({
				sessionID: call.sessionID,
				agent: call.agent,
				action: ACTION,
				resources: agents,
				save: agents,
				metadata: {
					mode: plan.mode,
					steps: plan.steps.map((step) => ({ key: step.key, agent: step.agent })),
				},
				source,
			});
			// Same check the built-in subagent tool makes, so its allow/deny/ask rules hold here too.
			for (const agent of agents) await subagentAssert(agent);
		}

		bounded(startedAt, call.sessionID, Date.now());
		// Reading the signal opts into a cooperative stop: on abort we interrupt the children and still return.
		const signal: AbortSignal | undefined = call.signal;
		const running = new Set<string>();
		const progress: Record<string, { agent: string; sessionID?: string; status: string }> = {};
		for (const step of plan.steps) progress[step.key] = { agent: step.agent, status: "pending" };
		const report = async (key: string, update: Partial<(typeof progress)[string]>) => {
			progress[key] = { ...progress[key], ...update };
			try {
				await call.progress?.({ mode: plan.mode, steps: progress });
			} catch {}
		};
		const stopped = new Set<string>();
		const stop = (sessionID: string) => {
			if (stopped.has(sessionID)) return Promise.resolve(undefined);
			stopped.add(sessionID);
			return interrupt(sessionID);
		};
		const onAbort = () => {
			for (const sessionID of running) void stop(sessionID);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		const aborted = new Promise<"aborted">((resolve) => {
			if (signal?.aborted) resolve("aborted");
			else signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
		});

		const runStep = async (step: Step, task: string): Promise<StepResult> => {
			const base = { key: step.key, agent: step.agent };
			if (signal?.aborted) {
				await report(step.key, { status: "cancelled" });
				return { ...base, status: "cancelled", output: "Not started: the workflow was stopped." };
			}
			const model = known.get(step.agent)?.model ?? parent?.model;
			let sessionID: string;
			try {
				const child = await ctx.session.create({
					parentID: call.sessionID,
					agent: step.agent,
					title: childTitle(step),
					...(model ? { model } : {}),
				});
				sessionID = child.id;
			} catch (error) {
				await report(step.key, { status: "failed" });
				return {
					...base,
					status: "failed",
					output: `Could not create the child session: ${String(error)}`,
				};
			}
			remember(sessionID, call.sessionID);
			running.add(sessionID);
			await report(step.key, { sessionID, status: "running" });

			let ended: "idle" | "error" | "aborted" | "timeout" = "aborted";
			let problem: string | undefined;
			try {
				if (!signal?.aborted) {
					await ctx.session.prompt({ sessionID, text: `${CHILD_PREAMBLE}\n${task}` });
					const waited = Promise.resolve()
						.then(() => ctx.session.wait({ sessionID }))
						.then(
							() => "idle" as const,
							(error: unknown) => {
								problem = `Waiting for the child failed: ${String(error)}`;
								return "error" as const;
							},
						);
					ended = await Promise.race([waited, aborted, ...(timeoutMs ? [sleep(timeoutMs)] : [])]);
					if (ended === "aborted" || ended === "timeout") {
						await stop(sessionID);
						await Promise.race([waited, sleep(graceMs)]);
					}
				} else await stop(sessionID);
			} catch (error) {
				ended = signal?.aborted ? "aborted" : "error";
				problem = `Could not prompt the child: ${String(error)}`;
			} finally {
				running.delete(sessionID);
			}

			const [info, messages] = await Promise.all([
				Promise.resolve()
					.then(() => ctx.session.get({ sessionID }))
					.catch(() => undefined),
				Promise.resolve()
					.then(() => ctx.session.context({ sessionID }))
					.catch(() => []),
			]);
			const final = lastAssistantText(messages ?? []);
			let status: StepStatus;
			if (ended === "aborted") status = "cancelled";
			else if (ended === "timeout") status = "timed_out";
			else if (ended === "error")
				// The wait broke, not necessarily the child: trust only an outcome that says it finished.
				status = info?.outcome === "succeeded" && !final.error ? "completed" : "failed";
			else if (info?.outcome === "interrupted") status = "cancelled";
			else if (info?.outcome === "failed" || final.error) status = "failed";
			else status = "completed";
			await report(step.key, { status });

			const notes = [
				ended === "timeout"
					? `Timed out after ${timeoutMs} ms; the child was interrupted.`
					: undefined,
				status !== "completed" ? problem : undefined,
				final.error ? `Error: ${final.error}` : undefined,
			].filter(Boolean);
			const output = status === "completed" ? final.text : [...notes, final.text].join("\n");
			return { ...base, sessionID, status, output };
		};

		/**
		 * Runs a `script` workflow. Host functions only: `agent` (one child), `parallel` (the same, fanned
		 * out within the `concurrency` cap), `log`. Every child is a normal workflow step, so it is created
		 * the same way (`parentID`, title, model), shows in the TUI, is interrupted on a stop, and comes
		 * back in the `<workflow-index>` trailer. `maxSteps` counts every `agent()` call in the script.
		 */
		const runScript = async (code: string) => {
			const logs: string[] = [];
			const steps: { seq: number; result: StepResult }[] = [];
			/** Children whose `runStep` is still resolving; a stop ends the worker before they answer. */
			const inFlight = new Set<Promise<StepResult>>();
			let used = 0;
			/** `log()` calls made, and the bytes and lines its output cap dropped. */
			let logCalls = 0;
			let logBytes = 0;
			let logsDropped = 0;
			// Slot pool for children: `concurrency` at once, the rest queue, like `mapLimited`.
			let activeSteps = 0;
			const stepQueue: (() => void)[] = [];
			const acquireStep = (): Promise<() => void> =>
				new Promise((resolve) => {
					const grant = () => {
						let released = false;
						resolve(() => {
							if (released) return;
							released = true;
							const next = stepQueue.shift();
							// Hand the slot over without dipping below the cap in between.
							if (next === undefined) activeSteps--;
							else next();
						});
					};
					if (activeSteps < concurrency) {
						activeSteps++;
						grant();
					} else stepQueue.push(grant);
				});

			const exhausted = () =>
				new Error(
					`The script already used its ${maxSteps} agent steps; raise maxSteps or run fewer agents.`,
				);

			const agentStep = async (input: unknown, where = "agent") => {
				const spec = agentSpec(input, where);
				if (!known.has(spec.agent)) throw new Error(unknownAgentError(spec.agent));
				// Fail fast when the budget is spent, so no permission prompt runs for a step that cannot start.
				if (used >= maxSteps) throw exhausted();
				const pending = used + 1;
				// The script cannot list its agents for the `workflow` action up front, so both asserts run per
				// call, in the order chain/tasks use: `workflow` first (so a `workflow: deny` rule holds for
				// scripts too), then `subagent` like the built-in tool.
				await ctx.permission.assert({
					sessionID: call.sessionID,
					agent: call.agent,
					action: ACTION,
					resources: [spec.agent],
					save: [spec.agent],
					metadata: {
						mode: "script",
						steps: [{ key: `step-${pending}`, agent: spec.agent }],
					},
					source,
				});
				await subagentAssert(spec.agent);
				// A denied call must not consume a slot, so the budget is claimed only now that both asserts
				// passed. The claim is synchronous and precedes the first await below, so two parallel calls
				// that both passed the check above cannot both take the last slot.
				if (used >= maxSteps) throw exhausted();
				const seq = ++used;
				const release = await acquireStep();
				const step = runStep({ key: `step-${seq}`, ...spec }, spec.task);
				inFlight.add(step);
				try {
					const result = await step;
					steps.push({ seq, result });
					return {
						text: result.output,
						sessionID: result.sessionID,
						ok: result.status === "completed",
					};
				} finally {
					inFlight.delete(step);
					release();
				}
			};

			const sandbox = createSandbox({
				functions: {
					agent: (input: unknown) => agentStep(input),
					parallel: (input: unknown) => {
						if (!Array.isArray(input))
							throw new Error("parallel([...]) takes an array of { agent, task, label? } objects");
						return Promise.all(input.map((item) => agentStep(item, "parallel")));
					},
					log: (input: unknown) => {
						// The call cap comes first: without it an awaited log loop only pauses the deadline.
						if (logCalls >= SCRIPT_LOG_MAX_CALLS)
							throw new Error(
								`The script called log() more than ${SCRIPT_LOG_MAX_CALLS} times; log less or drop the loop.`,
							);
						logCalls++;
						const line = typeof input === "string" ? input : (renderScriptValue(input) ?? "");
						const size = Buffer.byteLength(line, "utf8");
						// Same budget as the sandbox's console cap: past it lines are dropped, not thrown.
						if (logBytes + size > SCRIPT_LOG_MAX_BYTES) {
							logsDropped++;
							return undefined;
						}
						logBytes += size;
						logs.push(line);
						return undefined;
					},
				},
				globals: ["agent", "parallel", "log"],
				timeoutMs: scriptTimeoutMs,
				// The deadline pauses while the script waits on a child; this cap does not.
				hardTimeoutMs: timeoutMs ?? scriptTimeoutMs * SCRIPT_HARD_CAP_FACTOR,
			});

			let outcome: Awaited<ReturnType<typeof sandbox.run>>;
			try {
				outcome = await sandbox.run(code, { signal });
			} finally {
				await sandbox.close();
				// A stop or the hard cap ends the worker, but the children it started are host-side: stop
				// them, then wait (bounded by the interrupt grace) so the result can report them as cancelled.
				for (const sessionID of running) void stop(sessionID);
				if (inFlight.size > 0) await Promise.race([Promise.allSettled(inFlight), sleep(graceMs)]);
			}

			const ordered = steps.sort((a, b) => a.seq - b.seq).map((entry) => entry.result);
			const userStopped = signal?.aborted === true || userStoppedSince(call.sessionID);
			const abortedOutcome = outcome.error?.kind === "aborted";
			const content = formatScriptResult(ordered, {
				output: outcome.ok ? renderScriptValue(outcome.value) : undefined,
				logs: [...outcome.logs, ...logs],
				logsDropped: (outcome.logsDropped ?? 0) + logsDropped,
				stopped: userStopped || abortedOutcome,
				error:
					outcome.ok || abortedOutcome
						? undefined
						: [
								`${outcome.error?.name ?? "Error"}: ${outcome.error?.message ?? "unknown failure"}`,
								outcome.error?.stack?.trimEnd(),
							]
								.filter(Boolean)
								.join("\n"),
			});
			const first = ordered.find((result) => result.sessionID)?.sessionID;
			return {
				content,
				metadata: {
					mode: plan.mode,
					steps: ordered.map(({ key, agent, sessionID, status }) => ({
						key,
						agent,
						status,
						...(sessionID ? { sessionID } : {}),
					})),
					...(first ? { sessionID: first } : {}),
					...(outcome.ok ? {} : { scriptOk: false }),
				},
			};
		};

		if (plan.mode === "script") {
			const script = await runScript(plan.script!);
			signal?.removeEventListener("abort", onAbort);
			return script;
		}

		let results: StepResult[];
		try {
			if (plan.mode === "chain") {
				results = [];
				for (const step of plan.steps) {
					if (results.some((r) => r.status !== "completed")) {
						await report(step.key, { status: "skipped" });
						results.push({
							key: step.key,
							agent: step.agent,
							status: "skipped",
							output: "Not started: an earlier step did not complete.",
						});
						continue;
					}
					results.push(await runStep(step, renderChainTask(step.task, results)));
				}
			} else {
				results = await mapLimited(plan.steps, concurrency, (step) => runStep(step, step.task));
			}
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}

		const first = results.find((r) => r.sessionID)?.sessionID;
		return {
			content: formatResults(
				plan.mode,
				results,
				signal?.aborted === true || userStoppedSince(call.sessionID),
			),
			metadata: {
				mode: plan.mode,
				steps: results.map(({ key, agent, sessionID, status }) => ({
					key,
					agent,
					status,
					...(sessionID ? { sessionID } : {}),
				})),
				// Lets the TUI link the call to its first child, like the built-in subagent tool does.
				...(first ? { sessionID: first } : {}),
			},
		};
	}

	return { execute, contextHook, interrupted, maxSteps, concurrency };
}

const plugin: Plugin.Plugin = {
	id: "opencode-workflow",
	async setup(ctx) {
		const options = (ctx.options ?? {}) as Options;
		if (options.enabled === false) return;
		const workflow = createWorkflow(ctx, options);

		await ctx.tool.transform((editor) => {
			editor.add({
				name: TOOL,
				options: { codemode: false },
				description: description(workflow.maxSteps, workflow.concurrency),
				input: inputSchema(workflow.maxSteps),
				execute: (input, call) => workflow.execute(input, call),
			});
		});
		await ctx.session.hook("context", (event) => workflow.contextHook(event, "context"));
		await ctx.session.hook("compaction", (event) => workflow.contextHook(event, "compaction"));
		await ctx.session.hook("generate", (event) => workflow.contextHook(event, "generate"));

		// User stops of a parent, to recognise the wake-up its cancelled children cause.
		const events = new AbortController();
		void (async () => {
			try {
				for await (const event of ctx.event.subscribe({
					types: ["session.execution.interrupted"],
					signal: events.signal,
				}))
					if (event.type === "session.execution.interrupted")
						workflow.interrupted(event.data.sessionID, event.data.reason);
			} catch {
				// Stream closed (shutdown/reload); the result trailer still marks most stops.
			}
		})();
		return () => events.abort();
	},
};

export default plugin;
