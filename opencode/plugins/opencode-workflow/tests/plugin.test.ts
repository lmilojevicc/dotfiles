import { describe, expect, test } from "bun:test";
import plugin, {
	ACTION,
	SCRIPT_LOG_MAX_BYTES,
	SCRIPT_LOG_MAX_CALLS,
	SUBAGENT_ACTION,
	TOOL,
	createWorkflow,
	description,
	type Options,
} from "../index.ts";
import { CHILD_PREAMBLE } from "../lib.ts";

const AGENTS = [
	{
		id: "build",
		mode: "primary",
		hidden: false,
		permissions: [
			{ action: "*", resource: "*", effect: "allow" },
			{ action: "subagent", resource: "blocked", effect: "deny" },
		],
	},
	{ id: "title", mode: "primary", hidden: true, permissions: [] },
	{ id: "worker", mode: "subagent", hidden: false, description: "writes code", permissions: [] },
	{ id: "scout", mode: "all", hidden: false, description: "looks around", permissions: [] },
	{ id: "blocked", mode: "subagent", hidden: false, description: "denied", permissions: [] },
	{ id: "secret", mode: "subagent", hidden: true, permissions: [] },
];

const PARENT = "ses_parent";

/** Message of the error a promise rejects with; fails the test if it resolves. */
async function errorOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	throw new Error("expected the promise to reject");
}

interface MockOptions {
	reply?: (task: string) => string;
	/** Child stays busy until interrupted. */
	hold?: (task: string) => boolean;
	/** Child ignores interrupts too (stuck). */
	stuck?: (task: string) => boolean;
	/** session.wait rejects for this task. */
	waitFails?: (task: string) => boolean;
	/** How long a child takes to answer (default 2 ms). */
	delayMs?: number;
}

/**
 * In-memory stand-in for the plugin context: children answer `reply(task)` when waited on,
 * `hold` keeps one busy until interrupted. Cast to the real Context at the call site.
 */
function mockCtx(opts: MockOptions = {}) {
	const sessions = new Map<string, any>([
		[PARENT, { id: PARENT, model: { id: "m1", providerID: "mock" } }],
	]);
	const prompts = new Map<string, string>();
	const transcripts = new Map<string, any[]>();
	const waiters = new Map<string, () => void>();
	const calls: Record<string, any[]> = { create: [], prompt: [], interrupt: [], assert: [] };
	let n = 0;
	let active = 0;
	let peak = 0;
	const finish = (sessionID: string, outcome: string, text?: string) => {
		sessions.get(sessionID).outcome = outcome;
		transcripts.set(sessionID, [
			{ type: "user", content: [] },
			...(text === undefined ? [] : [{ type: "assistant", content: [{ type: "text", text }] }]),
		]);
		if (waiters.has(sessionID)) active--;
		waiters.get(sessionID)?.();
		waiters.delete(sessionID);
	};
	const ctx: any = {
		options: {},
		agent: { list: async () => ({ data: AGENTS }) },
		permission: { assert: async (input: any) => void calls.assert.push(input) },
		session: {
			get: async ({ sessionID }: any) => {
				const session = sessions.get(sessionID);
				if (!session) throw new Error(`no session ${sessionID}`);
				return session;
			},
			create: async (input: any) => {
				calls.create.push(input);
				const id = `ses_child${++n}`;
				sessions.set(id, { id, parentID: input.parentID, agent: input.agent, title: input.title });
				return sessions.get(id);
			},
			prompt: async (input: any) => {
				calls.prompt.push(input);
				prompts.set(input.sessionID, input.text);
				return { id: "msg" };
			},
			wait: ({ sessionID }: any) =>
				new Promise<void>((resolve, reject) => {
					const task = prompts.get(sessionID) ?? "";
					if (opts.waitFails?.(task)) return reject(new Error("stream closed"));
					active++;
					peak = Math.max(peak, active);
					if (opts.hold?.(task) || opts.stuck?.(task)) {
						waiters.set(sessionID, resolve);
						return;
					}
					setTimeout(() => {
						active--;
						finish(
							sessionID,
							"succeeded",
							(opts.reply ?? ((t) => `done: ${t.split("\n")[1]}`))(task),
						);
						resolve();
					}, opts.delayMs ?? 2);
				}),
			interrupt: async ({ sessionID }: any) => {
				calls.interrupt.push(sessionID);
				const task = prompts.get(sessionID) ?? "";
				if (waiters.has(sessionID) && !opts.stuck?.(task)) finish(sessionID, "interrupted");
				return { interrupted: true };
			},
			context: async ({ sessionID }: any) => transcripts.get(sessionID) ?? [],
			list: async ({ parentID }: any) => ({
				data: [...sessions.values()].filter((s) => s.parentID === parentID),
			}),
		},
	};
	return { ctx, calls, sessions, peak: () => peak };
}

const make = (ctx: any, options: Options = {}) => createWorkflow(ctx, options);

const call = (extra: Record<string, unknown> = {}): any => ({
	sessionID: PARENT,
	agent: "build",
	messageID: "msg_1",
	id: "call_1",
	...extra,
});

const steps = (mode: "chain" | "tasks", ...tasks: [string, string][]) => ({
	[mode]: tasks.map(([key, task], i) => ({ key, agent: i % 2 ? "scout" : "worker", task })),
});

describe("execute", () => {
	test("chain runs steps in order and passes outputs on", async () => {
		const { ctx, calls } = mockCtx({
			reply: (task) => `out(${task.split("\n").slice(1).join("|")})`,
		});
		const progress: any[] = [];
		const result = await make(ctx).execute(
			{
				chain: [
					{ key: "scan", agent: "scout", task: "scan the repo", label: "Scan" },
					{ key: "fix", agent: "worker", task: "fix {previous}" },
				],
			},
			call({ progress: async (u: any) => void progress.push(structuredClone(u)) }),
		);
		expect(calls.create.map((c) => [c.parentID, c.agent, c.title])).toEqual([
			[PARENT, "scout", "Scan · scout"],
			[PARENT, "worker", "fix · worker"],
		]);
		expect(calls.create[0].model).toEqual({ id: "m1", providerID: "mock" });
		expect(calls.prompt[0].text).toBe(`${CHILD_PREAMBLE}\nscan the repo`);
		expect(calls.prompt[1].text).toBe(`${CHILD_PREAMBLE}\nfix out(scan the repo)`);
		expect(result.metadata.steps).toEqual([
			{ key: "scan", agent: "scout", sessionID: "ses_child1", status: "completed" },
			{ key: "fix", agent: "worker", sessionID: "ses_child2", status: "completed" },
		]);
		expect(result.metadata.sessionID).toBe("ses_child1");
		expect(result.content).toContain(
			'<step key="fix" agent="worker" status="completed" sessionID="ses_child2">',
		);
		expect(result.content).toContain("out(fix out(scan the repo))");
		expect(result.content).toMatch(
			/<workflow-index stopped="false">ses_child1=completed ses_child2=completed<\/workflow-index>$/,
		);
		expect(progress.at(-1).steps.fix.status).toBe("completed");
	});

	test("tasks run in parallel, capped by concurrency", async () => {
		const { ctx, calls, peak } = mockCtx();
		const tasks = steps(
			"tasks",
			["a", "A"],
			["b", "B"],
			["c", "C"],
			["d", "D"],
			["e", "E"],
			["f", "F"],
		);
		const result = await make(ctx, { concurrency: 2 }).execute(tasks, call());
		expect(peak()).toBe(2);
		expect(calls.create).toHaveLength(6);
		expect(result.metadata.steps.map((s: any) => s.status)).toEqual(Array(6).fill("completed"));
		expect(result.metadata.steps.map((s: any) => s.key)).toEqual(["a", "b", "c", "d", "e", "f"]);

		const many = mockCtx();
		await make(many.ctx).execute(tasks, call());
		expect(many.peak()).toBe(4); // default concurrency
	});

	test("asserts workflow once and subagent per step agent", async () => {
		const { ctx, calls } = mockCtx();
		await make(ctx).execute(steps("tasks", ["a", "A"], ["b", "B"], ["c", "C"]), call());
		const source = { type: "tool", messageID: "msg_1", id: "call_1" };
		expect(calls.assert.map((a) => [a.action, a.resources])).toEqual([
			[ACTION, ["worker", "scout"]],
			[SUBAGENT_ACTION, ["worker"]],
			[SUBAGENT_ACTION, ["scout"]],
		]);
		for (const a of calls.assert)
			expect(a).toMatchObject({ sessionID: PARENT, agent: "build", source });
	});

	test("a denied subagent permission starts no child", async () => {
		const { ctx, calls } = mockCtx();
		ctx.permission.assert = async (input: any) => {
			calls.assert.push(input);
			if (input.action === SUBAGENT_ACTION && input.resources[0] === "scout")
				throw new Error("denied: scout");
		};
		expect(await errorOf(make(ctx).execute(steps("tasks", ["a", "A"], ["b", "B"]), call()))).toBe(
			"denied: scout",
		);
		expect(calls.create).toHaveLength(0);
	});

	test("rejects primary and unknown agents before starting anything", async () => {
		const { ctx, calls } = mockCtx();
		const wf = make(ctx);
		expect(
			await errorOf(wf.execute({ tasks: [{ key: "a", agent: "build", task: "x" }] }, call())),
		).toMatch(/primary agent/);
		expect(
			await errorOf(
				wf.execute(
					{
						chain: [
							{ key: "a", agent: "worker", task: "x" },
							{ key: "b", agent: "nope", task: "y" },
						],
					},
					call(),
				),
			),
		).toMatch(/Unknown subagent: nope\. Subagents: worker, scout, blocked$/);
		expect(await errorOf(wf.execute({ chain: [] }, call()))).toMatch(/non-empty/);
		expect(calls.create).toHaveLength(0);
		expect(calls.assert).toHaveLength(0);
	});

	test("refuses to run inside a child session", async () => {
		const { ctx, sessions, calls } = mockCtx();
		sessions.set("ses_kid", { id: "ses_kid", parentID: PARENT });
		expect(
			await errorOf(make(ctx).execute(steps("tasks", ["a", "x"]), call({ sessionID: "ses_kid" }))),
		).toMatch(/child session/);
		expect(calls.create).toHaveLength(0);
	});

	test("a failed chain step stops the chain", async () => {
		const { ctx } = mockCtx();
		const wait = ctx.session.wait;
		ctx.session.wait = async (input: any) => {
			await wait(input);
			if (input.sessionID === "ses_child1") (await ctx.session.get(input)).outcome = "failed";
		};
		const result = await make(ctx).execute(steps("chain", ["a", "x"], ["b", "y"]), call());
		expect(result.metadata.steps.map((s: any) => s.status)).toEqual(["failed", "skipped"]);
	});

	test("a wait failure is a failure, not a completion, and the chain stops", async () => {
		const { ctx, calls } = mockCtx({ waitFails: (t) => t.includes("first") });
		const result = await make(ctx).execute(steps("chain", ["a", "first"], ["b", "second"]), call());
		expect(result.metadata.steps.map((s: any) => s.status)).toEqual(["failed", "skipped"]);
		expect(result.content).toContain("Waiting for the child failed: Error: stream closed");
		expect(calls.create).toHaveLength(1);
		// Reported as "error", so the child's real final notice ("completed") will not be stubbed.
		expect(result.content).toContain(
			'<workflow-index stopped="false">ses_child1=error</workflow-index>',
		);
	});

	test("timeoutMs interrupts a slow child and reports it timed out", async () => {
		const { ctx, calls } = mockCtx({ hold: (t) => t.includes("slow") });
		const result = await make(ctx, { timeoutMs: 20 }).execute(
			steps("tasks", ["a", "slow"], ["b", "fast"]),
			call(),
		);
		expect(calls.interrupt).toEqual(["ses_child1"]);
		expect(result.metadata.steps.map((s: any) => s.status)).toEqual(["timed_out", "completed"]);
		expect(result.content).toContain("Timed out after 20 ms");
	});

	test("a stuck child is reported after the interrupt grace", async () => {
		const { ctx } = mockCtx({ stuck: () => true });
		const started = Date.now();
		const result = await make(ctx, { timeoutMs: 10, interruptGraceMs: 30 }).execute(
			steps("tasks", ["a", "x"]),
			call(),
		);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(result.metadata.steps[0].status).toBe("timed_out");
	});
});

describe("script", () => {
	test("feeds one step's output into the next, and returns the script's value", async () => {
		const { ctx, calls } = mockCtx({
			reply: (task) => `out(${task.split("\n").slice(1).join("|")})`,
		});
		const result = await make(ctx).execute(
			{
				script: [
					'const scan = await agent({ agent: "scout", task: "scan the repo", label: "Scan" });',
					'log("scanned: " + scan.sessionID);',
					'const fix = await agent({ agent: "worker", task: "fix " + scan.text });',
					"return fix.text;",
				].join("\n"),
			},
			call(),
		);
		expect(calls.create.map((c) => [c.parentID, c.agent, c.title])).toEqual([
			[PARENT, "scout", "Scan · scout"],
			[PARENT, "worker", "step-2 · worker"],
		]);
		expect(calls.prompt[0].text).toBe(`${CHILD_PREAMBLE}\nscan the repo`);
		expect(calls.prompt[1].text).toBe(`${CHILD_PREAMBLE}\nfix out(scan the repo)`);
		expect(result.content).toContain("Output:\n\nout(fix out(scan the repo))");
		expect(result.content).toContain("scanned: ses_child1");
		expect(result.metadata.mode).toBe("script");
		expect(result.metadata.steps).toEqual([
			{ key: "step-1", agent: "scout", status: "completed", sessionID: "ses_child1" },
			{ key: "step-2", agent: "worker", status: "completed", sessionID: "ses_child2" },
		]);
		expect(result.metadata.sessionID).toBe("ses_child1");
		expect(result.content).toMatch(
			/<workflow-index stopped="false">ses_child1=completed ses_child2=completed<\/workflow-index>$/,
		);
	});

	test("a loop stops on the condition the script chooses", async () => {
		const { ctx, calls } = mockCtx({
			reply: (task) => (task.includes("round 2") ? "STOP" : task.split("\n").slice(1).join("|")),
		});
		const result = await make(ctx).execute(
			{
				script: [
					"const seen = [];",
					"for (let i = 0; i < 5; i++) {",
					'  const step = await agent({ agent: "worker", task: "round " + i });',
					"  seen.push(step.text);",
					'  if (step.text === "STOP") break;',
					"}",
					"return seen;",
				].join("\n"),
			},
			call(),
		);
		expect(calls.create).toHaveLength(3);
		expect(result.metadata.steps.map((s: any) => s.key)).toEqual(["step-1", "step-2", "step-3"]);
		expect(result.content).toContain('"STOP"');
		expect(result.content).toContain("Workflow script (3 agent steps): 3 completed.");
	});

	test("parallel fans out over three agents within the concurrency cap", async () => {
		const mock = mockCtx();
		const result = await make(mock.ctx, { concurrency: 2 }).execute(
			{
				script: [
					"const fan = await parallel([",
					'  { agent: "worker", task: "A" },',
					'  { agent: "scout", task: "B" },',
					'  { agent: "worker", task: "C" },',
					"]);",
					"return fan.map((step) => step.ok);",
				].join("\n"),
			},
			call(),
		);
		expect(mock.peak()).toBe(2);
		expect(mock.calls.create).toHaveLength(3);
		expect(result.metadata.steps.map((s: any) => s.status)).toEqual([
			"completed",
			"completed",
			"completed",
		]);
		expect(result.content).toContain("Output:\n\n[\n  true,");
	});

	test("maxSteps counts across the whole script and fails it clearly", async () => {
		const { ctx, calls } = mockCtx();
		const result = await make(ctx, { maxSteps: 2 }).execute(
			{
				script: [
					'for (let i = 0; i < 3; i++) await agent({ agent: "worker", task: "round " + i });',
					'return "unreachable";',
				].join("\n"),
			},
			call(),
		);
		expect(calls.create).toHaveLength(2);
		expect(result.metadata.steps).toHaveLength(2);
		expect(result.content).toContain("already used its 2 agent steps");
		expect(result.content).toContain("The script did not finish");
		expect(result.metadata.scriptOk).toBe(false);
	});

	test("caps the log output and reports the dropped lines", async () => {
		const { ctx } = mockCtx();
		// 2048 lines of 1 KiB: twice the 1 MiB budget the sandbox also gives `console.*`.
		const result = await make(ctx).execute(
			{ script: 'for (let i = 0; i < 2048; i++) log("x".repeat(1024)); return "done";' },
			call(),
		);
		const kept = SCRIPT_LOG_MAX_BYTES / 1024;
		expect(result.content).toContain(`[${2048 - kept} script log line(s) dropped: output cap]`);
		expect(result.content).toContain("Output:\n\ndone");
		expect(result.metadata.scriptOk).toBeUndefined();
	});

	test("rejects log() past the call cap, so an awaited log loop ends", async () => {
		const { ctx } = mockCtx();
		const result = await make(ctx).execute(
			{
				script: `for (let i = 0; i < ${SCRIPT_LOG_MAX_CALLS + 1}; i++) await log("x");\nreturn "unreachable";`,
			},
			call(),
		);
		expect(result.content).toContain(
			`The script called log() more than ${SCRIPT_LOG_MAX_CALLS} times`,
		);
		expect(result.content).toContain("The script did not finish");
		expect(result.metadata.scriptOk).toBe(false);
	});

	test("a denied agent() does not consume a maxSteps slot", async () => {
		const { ctx, calls } = mockCtx();
		ctx.permission.assert = async (input: any) => {
			calls.assert.push(input);
			if (input.action === ACTION && input.resources[0] === "scout")
				throw new Error("denied: scout");
		};
		const result = await make(ctx).execute(
			{
				script: [
					'try { await agent({ agent: "scout", task: "A" }); } catch (error) { log("denied"); }',
					'for (let i = 0; i < 16; i++) await agent({ agent: "worker", task: "round " + i });',
					'return "finished";',
				].join("\n"),
			},
			call(),
		);
		// 16 is the whole default budget: one denied call must not have taken the last slot.
		expect(calls.create).toHaveLength(16);
		expect(result.metadata.steps).toHaveLength(16);
		expect(result.content).toContain("Workflow script (16 agent steps): 16 completed.");
		expect(result.content).toContain("Output:\n\nfinished");
	});

	test("an unknown agent rejects inside the script and starts no child", async () => {
		const { ctx, calls } = mockCtx();
		const result = await make(ctx).execute(
			{
				script:
					'try { await agent({ agent: "nope", task: "x" }); } catch (error) { return "caught: " + error.message; }',
			},
			call(),
		);
		expect(result.content).toContain("caught: Unknown subagent: nope");
		expect(calls.create).toHaveLength(0);
	});

	test("asserts workflow then subagent per agent while the script runs", async () => {
		const { ctx, calls } = mockCtx();
		await make(ctx).execute(
			{
				script: [
					'await agent({ agent: "scout", task: "A" });',
					'await agent({ agent: "worker", task: "B" });',
				].join("\n"),
			},
			call(),
		);
		expect(calls.assert.map((a) => [a.action, a.resources])).toEqual([
			[ACTION, ["scout"]],
			[SUBAGENT_ACTION, ["scout"]],
			[ACTION, ["worker"]],
			[SUBAGENT_ACTION, ["worker"]],
		]);
		for (const a of calls.assert)
			expect(a).toMatchObject({
				sessionID: PARENT,
				agent: "build",
				source: { type: "tool", messageID: "msg_1", id: "call_1" },
			});
	});

	test("a denied workflow permission refuses that agent() call", async () => {
		const { ctx, calls } = mockCtx();
		ctx.permission.assert = async (input: any) => {
			calls.assert.push(input);
			if (input.action === ACTION && input.resources[0] === "scout")
				throw new Error("denied: scout");
		};
		const result = await make(ctx).execute(
			{
				script: [
					'try { await agent({ agent: "scout", task: "A" }); } catch (error) { log("blocked: " + error.message); }',
					'const ok = await agent({ agent: "worker", task: "B" });',
					"return ok.ok;",
				].join("\n"),
			},
			call(),
		);
		expect(result.content).toContain("blocked: denied: scout");
		expect(result.metadata.steps.map((s: any) => s.agent)).toEqual(["worker"]);
		// The workflow assert runs first, so the subagent rule was never reached for the denied agent.
		expect(calls.assert.map((a) => [a.action, a.resources[0]])).toEqual([
			[ACTION, "scout"],
			[ACTION, "worker"],
			[SUBAGENT_ACTION, "worker"],
		]);
	});

	test("a denied subagent permission stops that step, not the script", async () => {
		const { ctx, calls } = mockCtx();
		ctx.permission.assert = async (input: any) => {
			calls.assert.push(input);
			if (input.resources[0] === "scout") throw new Error("denied: scout");
		};
		const result = await make(ctx).execute(
			{
				script: [
					'try { await agent({ agent: "scout", task: "A" }); } catch (error) { log("denied: " + error.message); }',
					'const ok = await agent({ agent: "worker", task: "B" });',
					"return ok.ok;",
				].join("\n"),
			},
			call(),
		);
		expect(result.content).toContain("denied: denied: scout");
		expect(result.metadata.steps.map((s: any) => s.agent)).toEqual(["worker"]);
	});

	test("the script deadline pauses while it waits on a child", async () => {
		// The child answers after 400 ms with a 200 ms script deadline: the deadline counts compute
		// time only, so the run must finish (the codemode sandbox pauses it on every host call).
		const { ctx } = mockCtx({ delayMs: 400 });
		const result = await make(ctx, { scriptTimeoutMs: 200 }).execute(
			{
				script: [
					'const step = await agent({ agent: "worker", task: "slow child" });',
					"return step.ok;",
				].join("\n"),
			},
			call(),
		);
		expect(result.content).toContain("Output:\n\ntrue");
		expect(result.metadata.scriptOk).toBeUndefined();
	});

	test("refuses a script inside a child session", async () => {
		const { ctx, sessions, calls } = mockCtx();
		sessions.set("ses_kid", { id: "ses_kid", parentID: PARENT });
		expect(
			await errorOf(make(ctx).execute({ script: 'return "x";' }, call({ sessionID: "ses_kid" }))),
		).toMatch(/child session/);
		expect(calls.create).toHaveLength(0);
	});
});

describe("cancellation", () => {
	test("abort mid-script interrupts every running child and reports the stop", async () => {
		const { ctx, calls } = mockCtx({ hold: () => true });
		const controller = new AbortController();
		const pending = make(ctx).execute(
			{
				script: [
					'const started = await Promise.all([agent({ agent: "worker", task: "A" }), agent({ agent: "scout", task: "B" })]);',
					'return "unreachable";',
				].join("\n"),
			},
			call({ signal: controller.signal }),
		);
		while (calls.prompt.length < 2) await Bun.sleep(1);
		await Bun.sleep(1);
		controller.abort();
		const result = await pending;
		expect(calls.interrupt.toSorted((a, b) => a.localeCompare(b))).toEqual([
			"ses_child1",
			"ses_child2",
		]);
		expect(result.metadata.steps.map((s: any) => s.status)).toEqual(["cancelled", "cancelled"]);
		expect(result.content).toContain("The user stopped this workflow.");
		expect(result.content).toContain('stopped="true"');
	});

	test("abort interrupts every running child and marks the result stopped", async () => {
		const { ctx, calls } = mockCtx({ hold: () => true });
		const controller = new AbortController();
		const pending = make(ctx).execute(
			steps("tasks", ["a", "A"], ["b", "B"]),
			call({ signal: controller.signal }),
		);
		while (calls.prompt.length < 2) await Bun.sleep(1);
		await Bun.sleep(1);
		controller.abort();
		const result = await pending;
		expect(calls.interrupt.toSorted((a, b) => a.localeCompare(b))).toEqual([
			"ses_child1",
			"ses_child2",
		]);
		expect(result.metadata.steps.map((s: any) => s.status)).toEqual(["cancelled", "cancelled"]);
		expect(result.content).toContain("The user stopped this workflow.");
		expect(result.content).toContain('stopped="true"');
	});

	test("abort in a chain leaves later steps unstarted", async () => {
		const { ctx, calls } = mockCtx({ hold: (t) => t.includes("first") });
		const controller = new AbortController();
		const pending = make(ctx).execute(
			steps("chain", ["a", "first"], ["b", "second"]),
			call({ signal: controller.signal }),
		);
		while (calls.prompt.length < 1) await Bun.sleep(1);
		await Bun.sleep(1);
		controller.abort();
		const result = await pending;
		expect(calls.interrupt).toEqual(["ses_child1"]);
		expect(calls.create).toHaveLength(1);
		expect(result.metadata.steps.map((s: any) => s.status)).toEqual(["cancelled", "skipped"]);
	});

	test("an already aborted call starts nothing", async () => {
		const { ctx, calls } = mockCtx();
		const controller = new AbortController();
		controller.abort();
		const result = await make(ctx).execute(
			steps("tasks", ["a", "A"]),
			call({ signal: controller.signal }),
		);
		expect(calls.create).toHaveLength(0);
		expect(result.metadata.steps[0].status).toBe("cancelled");
	});
});

describe("context hook", () => {
	const tools = () => ({
		[TOOL]: { description: "Run a workflow.", input: {} },
		read: { description: "r", input: {} },
	});
	const toolResult = (content: string) => ({
		role: "tool",
		content: [
			{ type: "tool-result", id: "call_1", name: TOOL, result: { type: "text", value: content } },
		],
	});
	const notice = (id: string, childID: string, state = "completed") => ({
		id,
		role: "user",
		metadata: { source: "subagent", childID, agent: "worker", state },
		content: [
			{
				type: "text",
				text: `<background-result sessionID="${childID}">long output</background-result>`,
			},
		],
	});
	const text = (m: any) => m.content[0].text as string;

	test("hides the tool in child sessions (recursion guard)", async () => {
		const { ctx, sessions } = mockCtx();
		sessions.set("ses_kid", { id: "ses_kid", parentID: PARENT });
		const event: any = { sessionID: "ses_kid", agent: "worker", tools: tools(), messages: [] };
		await make(ctx).contextHook(event);
		expect(Object.keys(event.tools)).toEqual(["read"]);
	});

	test("lists visible subagents the calling agent may use", async () => {
		const { ctx } = mockCtx();
		const event: any = { sessionID: PARENT, agent: "build", tools: tools(), messages: [] };
		await make(ctx).contextHook(event);
		expect(event.tools[TOOL].description).toBe(
			"Run a workflow.\n\nAvailable subagents:\n- scout: looks around\n- worker: writes code",
		);
	});

	test("stubs only the first notice per reported child with the same state", async () => {
		const { ctx } = mockCtx();
		const wf = make(ctx);
		const result = await wf.execute(steps("tasks", ["a", "A"], ["b", "B"]), call());
		const messages: any[] = [
			{ role: "user", content: [{ type: "text", text: "go" }] },
			toolResult(result.content),
			notice("n1", "ses_child1"),
			notice("n2", "ses_child2", "error"), // state differs from what the tool reported
			notice("n3", "ses_foreign"),
			notice("n4", "ses_child1"), // later work on the same child
		];
		const event: any = { sessionID: PARENT, agent: "build", tools: tools(), messages };
		await wf.contextHook(event);
		expect(text(messages[2])).toMatch(/Already reported in the workflow tool result/);
		expect(text(messages[3])).toContain("long output");
		expect(text(messages[4])).toContain("long output");
		expect(text(messages[5])).toContain("long output");
		expect(ctx.session.interrupt).toBeDefined();
	});

	test("dedupe needs no plugin state: a fresh instance stubs the same notice", async () => {
		const { ctx } = mockCtx();
		const result = await make(ctx).execute(steps("tasks", ["a", "A"]), call());
		const messages: any[] = [toolResult(result.content), notice("n1", "ses_child1")];
		await make(ctx).contextHook({
			sessionID: PARENT,
			agent: "build",
			tools: tools(),
			messages,
		} as any);
		expect(text(messages[1])).toMatch(/Already reported/);
	});

	test("a user stop: notices say end the turn, and the wake-up request is interrupted", async () => {
		const { ctx, calls } = mockCtx({ hold: () => true });
		const wf = make(ctx);
		const controller = new AbortController();
		const pending = wf.execute(
			steps("tasks", ["a", "A"], ["b", "B"]),
			call({ signal: controller.signal }),
		);
		while (calls.prompt.length < 2) await Bun.sleep(1);
		controller.abort();
		const result = await pending;
		calls.interrupt.length = 0;

		const messages: any[] = [
			{ role: "user", content: [{ type: "text", text: "go" }] },
			toolResult(result.content),
			notice("n1", "ses_child1", "cancelled"),
			notice("n2", "ses_child2", "cancelled"),
		];
		await wf.contextHook({ sessionID: PARENT, agent: "build", tools: tools(), messages } as any);
		expect(text(messages[2])).toMatch(/user stopped this workflow.*end your turn now/);
		expect(text(messages[3])).toMatch(/user stopped this workflow/);
		await Bun.sleep(1);
		expect(calls.interrupt).toEqual([PARENT]);

		// Once the user writes again, the stop no longer ends anything.
		calls.interrupt.length = 0;
		messages.push({ role: "user", content: [{ type: "text", text: "try again" }] });
		await wf.contextHook({ sessionID: PARENT, agent: "build", tools: tools(), messages } as any);
		await Bun.sleep(1);
		expect(calls.interrupt).toEqual([]);

		// Compaction never interrupts.
		messages.pop();
		await wf.contextHook(
			{ sessionID: PARENT, agent: "build", tools: tools(), messages } as any,
			"compaction",
		);
		await Bun.sleep(1);
		expect(calls.interrupt).toEqual([]);
	});

	test("a parent stop seen only as an event (children already interrupted) still ends the wake-up", async () => {
		// Children end "interrupted" before the tool's signal fires: the trailer says stopped="false".
		const { ctx, calls, sessions } = mockCtx();
		const wf = make(ctx);
		const wait = ctx.session.wait;
		ctx.session.wait = async (input: any) => {
			await wait(input);
			sessions.get(input.sessionID).outcome = "interrupted";
		};
		const result = await wf.execute(steps("tasks", ["a", "A"]), call());
		expect(result.content).toContain('stopped="false">ses_child1=cancelled');
		const messages: any[] = [toolResult(result.content), notice("n1", "ses_child1", "cancelled")];

		// Without a user stop of the parent (e.g. one child interrupted in the TUI): nothing ends.
		await wf.contextHook({ sessionID: PARENT, agent: "build", tools: tools(), messages } as any);
		await Bun.sleep(1);
		expect(calls.interrupt).toEqual([]);
		expect(text(messages[1])).toMatch(/Already reported/);

		wf.interrupted("ses_unrelated", "user");
		wf.interrupted(PARENT, "superseded");
		const again: any[] = [toolResult(result.content), notice("n1", "ses_child1", "cancelled")];
		await wf.contextHook({
			sessionID: PARENT,
			agent: "build",
			tools: tools(),
			messages: again,
		} as any);
		await Bun.sleep(1);
		expect(calls.interrupt).toEqual([]);

		wf.interrupted(PARENT, "user");
		const stopped: any[] = [toolResult(result.content), notice("n1", "ses_child1", "cancelled")];
		await wf.contextHook({
			sessionID: PARENT,
			agent: "build",
			tools: tools(),
			messages: stopped,
		} as any);
		await Bun.sleep(1);
		expect(calls.interrupt).toEqual([PARENT]);
		expect(text(stopped[1])).toMatch(/user stopped this workflow/);
	});

	test("a finished workflow does not interrupt the parent", async () => {
		const { ctx, calls } = mockCtx();
		const wf = make(ctx);
		const result = await wf.execute(steps("tasks", ["a", "A"]), call());
		const messages: any[] = [toolResult(result.content), notice("n1", "ses_child1")];
		await wf.contextHook({ sessionID: PARENT, agent: "build", tools: tools(), messages } as any);
		await Bun.sleep(1);
		expect(calls.interrupt).toEqual([]);
	});
});

describe("plugin setup", () => {
	test("the description documents the three forms", () => {
		const text = description(16, 4);
		expect(text).toContain("`chain`");
		expect(text).toContain("`tasks`");
		expect(text).toContain("Or `script`");
		expect(text).toContain("await agent({");
		expect(text).toContain("await parallel([");
		expect(text).toContain("16-step limit");
	});

	test("registers the tool and the hooks", async () => {
		const { ctx } = mockCtx();
		const added: any[] = [];
		const hooks: string[] = [];
		const full: any = {
			...ctx,
			tool: { transform: async (fn: any) => fn({ add: (tool: any) => added.push(tool) }) },
			session: { ...ctx.session, hook: async (name: string) => void hooks.push(name) },
		};
		await plugin.setup(full);
		expect(added.map((t) => [t.name, t.options])).toEqual([[TOOL, { codemode: false }]]);
		expect(added[0].input.properties.chain.maxItems).toBe(16);
		expect(added[0].input.properties.script.type).toBe("string");
		expect(added[0].description).toContain("Or `script`");
		expect(hooks).toEqual(["context", "compaction", "generate"]);
	});

	test("enabled: false registers nothing", async () => {
		const added: any[] = [];
		await plugin.setup({
			options: { enabled: false },
			tool: { transform: async (fn: any) => fn({ add: (t: any) => added.push(t) }) },
		} as any);
		expect(added).toHaveLength(0);
	});
});
