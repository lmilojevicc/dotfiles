/**
 * End to end through a real Pi session: the faux model makes the tool calls, the extension replaces
 * the bash tool, and real processes run. PI_BASH_WAIT_SECONDS is 1
 * (see tests/setup.mjs).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import bashImproved from "../index.ts";
import { groupAlive } from "../tasks.ts";
import { dirname } from "node:path";

interface Harness {
	session: AgentSession;
	calls: () => number;
	close: (reason?: "quit" | "reload" | "new" | "resume" | "fork") => Promise<void>;
}

interface HarnessOptions {
	mode?: "rpc" | "print" | "tui";
	/** Agent dir and scratch space; pass the same one to reopen a session. */
	dir?: string;
	/** Continue an existing session, for example one reopened from a session file. */
	sessionManager?: SessionManager;
	/** Stand-in for the terminal, so notifications can be observed. */
	ui?: Record<string, unknown>;
	/** Receives each call's `structuredContent`; Pi's tool result messages do not keep it. */
	structuredResults?: unknown[];
	/** More extensions loaded next to bash-enhanced. */
	extensions?: Array<(pi: ExtensionAPI) => void>;
}

/** Report the machine-readable half of every tool result, which session history drops. */
function structuredResultCapture(results: unknown[]): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.on("tool_result", (event) => {
			results.push(event.structuredContent);
		});
	};
}

async function harness(
	responses: FauxResponseStep[],
	options: HarnessOptions = {},
): Promise<Harness> {
	const dir = options.dir ?? mkdtempSync(join(tmpdir(), "session-"));
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses(responses);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: join(dir, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		extensionFactories: [
			bashImproved,
			...(options.structuredResults ? [structuredResultCapture(options.structuredResults)] : []),
			...(options.extensions ?? []),
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(dir),
		settingsManager: SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false },
		}),
		tools: ["bash"],
	});
	await session.bindExtensions({ mode: options.mode ?? "rpc", uiContext: options.ui as never });
	return {
		session,
		calls: () => faux.state.callCount,
		close: async (reason = "quit") => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason });
			session.dispose();
		},
	};
}

function bash(args: Record<string, unknown>): FauxResponseStep {
	return fauxAssistantMessage(fauxToolCall("bash", args), { stopReason: "toolUse" });
}

function text(message: { content: unknown }): string {
	const content = message.content as string | Array<{ type: string; text?: string }>;
	return typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
}

function toolResults(
	session: AgentSession,
): Array<{ content: unknown; isError?: boolean; details?: any }> {
	return session.messages.filter((message) => message.role === "toolResult") as never;
}

function notices(session: AgentSession): string[] {
	return session.messages
		.filter(
			(message) =>
				message.role === "custom" &&
				(message as { customType?: string }).customType === "background-task",
		)
		.map(text);
}

async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stand-in for the terminal: records notifications and widgets, answers dialogs from a script. */
function fakeTui(answers: Array<string | undefined> = []) {
	const notified: string[] = [];
	const widgets: Array<string[] | undefined> = [];
	const dialogs: Array<{ kind: string; title: string; options?: string[]; text?: string }> = [];
	return {
		notified,
		widgets,
		dialogs,
		ui: {
			theme: {
				fg: (_color: string, value: string) => value,
				bg: (_color: string, value: string) => value,
			},
			notify: (message: string) => notified.push(message),
			setStatus: () => {},
			setWidget: (_key: string, lines: string[] | undefined) => widgets.push(lines),
			select: async (title: string, options: string[]) => {
				dialogs.push({ kind: "select", title, options });
				const answer = answers.shift();
				return answer === undefined
					? undefined
					: (options.find((option) => option.startsWith(answer)) ?? answer);
			},
			editor: async (title: string, prefill?: string) => {
				dialogs.push({ kind: "editor", title, text: prefill });
				return undefined;
			},
		},
	};
}

test("a long command returns after the wait, and its exit wakes the agent with the result", async () => {
	const h = await harness([
		bash({ command: "echo begin; sleep 2; echo finish" }),
		fauxAssistantMessage("It is still building."),
		fauxAssistantMessage("The build finished."),
	]);
	try {
		const started = Date.now();
		await h.session.prompt("build it");
		assert.ok(Date.now() - started < 1900, `the turn took ${Date.now() - started}ms`);
		const [result] = toolResults(h.session);
		assert.match(
			text(result),
			/^begin\n\nStill running after 1s, so it continues in the background as task 1 \(pid (\d+)\)\.\nYou will be notified automatically when it exits, with its output\. Don't poll, sleep or read its log in a loop .*\nFull output: .*task-1\.log\. To stop it: `kill -- -\1`\.$/,
		);
		assert.equal(result.details.backgroundTask.id, 1);
		assert.equal(result.details.backgroundTask.status, "running");

		await until(() => h.calls() === 3 && h.session.isStreaming === false);
		const [notice] = notices(h.session);
		assert.match(
			notice,
			/^Background task 1 `echo begin; sleep 2; echo finish` exited with code 0 after 2s\.\nLast output:\nbegin\nfinish\nFull output: .*task-1\.log$/,
		);
	} finally {
		await h.close();
	}
});

test("run_in_background returns at once; a task the model kills sends no message", async () => {
	const structured: unknown[] = [];
	const pid = () => (structured[0] as { pid: number }).pid;
	const h = await harness(
		[
			bash({
				command: "echo ready; sleep 30",
				description: "Start the dev server",
				run_in_background: "true",
			}),
			// `kill -0` only looks, so it leaves the task alone; the kill after it stops the whole group.
			() => bash({ command: `kill -0 ${pid()}` }),
			() => bash({ command: `kill -TERM -- -${pid()}` }),
			fauxAssistantMessage("Stopped it."),
		],
		{ structuredResults: structured },
	);
	try {
		const started = Date.now();
		await h.session.prompt("start the server, then stop it");
		const results = toolResults(h.session).map(text);
		assert.match(
			results[0],
			/^ready\n\nRunning in the background as task 1 \(pid \d+\)\.\nYou will be notified/,
		);
		assert.deepEqual(structured[0], {
			...(structured[0] as object),
			task_id: "1",
			running: true,
			exit_code: null,
		});
		assert.ok(Date.now() - started < 4000);
		await until(() => !groupAlive(pid()));
		await sleep(700);
		assert.equal(h.calls(), 4);
		assert.deepEqual(notices(h.session), [], "a task the model killed sends no message");
		await h.session.prompt("/tasks");
		assert.match(
			notices(h.session).at(-1) ?? "",
			/^1 {2}Start the dev server {2}was stopped after \d+s/,
		);
	} finally {
		await h.close();
	}
});

test("the exit message names the description and the command", async () => {
	const h = await harness([
		bash({ command: "sleep 1.5; echo ok", description: "Check things" }),
		fauxAssistantMessage("Waiting."),
		fauxAssistantMessage("Done."),
	]);
	try {
		await h.session.prompt("run it");
		await until(() => h.calls() === 3 && h.session.isStreaming === false);
		assert.match(
			notices(h.session)[0],
			/^Background task 1 Check things exited with code 0 after 2s\.\nCommand: `sleep 1\.5; echo ok`\nLast output:\nok\n/,
		);
	} finally {
		await h.close();
	}
});

test("a foreground sleep is refused, and the answer points at the running tasks", async () => {
	const structured: unknown[] = [];
	const h = await harness(
		[
			bash({ command: "sleep 30 && curl localhost:3000" }),
			bash({ command: "sleep 30", run_in_background: true }),
			bash({ command: "sleep 1m; tail log" }),
			bash({ command: "sleep 0.2 && echo short" }),
			bash({ command: "for i in 1 2; do sleep 0.1; done; echo looped" }),
			fauxAssistantMessage("Done."),
		],
		{ structuredResults: structured },
	);
	try {
		const started = Date.now();
		await h.session.prompt("wait for it");
		const results = toolResults(h.session);
		assert.match(
			text(results[0]),
			/^Not run: `sleep 30` would only hold you up\..*\nNone of your background tasks is still running\./,
		);
		assert.equal(results[0].isError, true);
		assert.equal((structured[0] as { exit_code?: number }).exit_code, 1);
		assert.match(text(results[1]), /Running in the background as task 1/);
		assert.match(
			text(results[2]),
			/^Not run: `sleep 60` would only hold you up\.\nYou will be notified automatically when it exits.*end your turn.*Running: 1 `sleep 30`\.$/,
		);
		assert.equal(text(results[3]), "short\n");
		assert.equal(text(results[4]), "looped\n");
		assert.ok(Date.now() - started < 5000);
	} finally {
		await h.close();
	}
});

test("the tool text says what the timeout does, that exits are notified, and not to poll", async () => {
	const tools: Array<{ name: string; description?: string; parameters?: any }> = [];
	let prompt = "";
	const h = await harness([
		(context) => {
			for (const message of context.messages) {
				if (message.role !== "system") continue;
				tools.push(...(message.toolsAdded ?? []));
				prompt += Object.values(message.sections ?? {}).join("\n");
			}
			return fauxAssistantMessage("Done.");
		},
	]);
	try {
		await h.session.prompt("hi");
		assert.deepEqual(
			tools.map((tool) => tool.name),
			["bash"],
			"bash is the only tool: nothing to poll or wait with",
		);
		const bashTool = tools.find((tool) => tool.name === "bash");
		const { run_in_background, timeout, description } = bashTool?.parameters?.properties ?? {};
		assert.deepEqual(Object.keys(bashTool?.parameters?.properties ?? {}), [
			"command",
			"timeout",
			"run_in_background",
			"description",
			"cwd",
		]);
		assert.match(
			bashTool?.description ?? "",
			/still running after its timeout \(default 1s\) is not killed: it moves to the background .*notified automatically.*Don't poll or sleep .*`kill -- -<pid>`/s,
		);
		assert.match(
			timeout?.description ?? "",
			/^Seconds to wait before the command moves to the background \(default 1, at most 600\); it is not killed\. With run_in_background: kill it/,
		);
		assert.match(run_in_background?.description ?? "", /you are notified when it exits/);
		assert.match(description?.description ?? "", /5-10 words/);
		assert.match(
			prompt,
			/You will be notified automatically when it exits, with its output\. Don't poll/,
		);
		assert.match(prompt, /or end your turn and you will be re-invoked when it exits/);
		assert.match(prompt, /Only a server the user wants left running should outlive your reply/);
		assert.match(prompt, /Use `cwd` to run a command in another directory/);
		assert.match(prompt, /don't append `; echo \$\?`, `\|\| true`/);
		assert.doesNotMatch(prompt, /tasks (wait|output|stop)/);
	} finally {
		await h.close();
	}
});

test("a failed task wakes the agent and reads as a failure", async () => {
	const h = await harness([
		bash({ command: "sleep 1.3; echo boom >&2; exit 2" }),
		fauxAssistantMessage("Waiting."),
		fauxAssistantMessage("It failed."),
	]);
	try {
		await h.session.prompt("test it");
		await until(() => h.calls() === 3 && h.session.isStreaming === false);
		const [notice] = notices(h.session);
		assert.match(notice, /exited with code 2 after 1s\.\nLast output:\nboom\n/);
		const message = h.session.messages.find((m) => m.role === "custom") as {
			details?: { failed?: boolean; status?: string };
		};
		assert.equal(message.details?.failed, true);
		assert.equal(message.details?.status, "failed");
	} finally {
		await h.close();
	}
});

test("commands run without editors, pagers, credential prompts or stdin that need a terminal", async () => {
	const h = await harness([
		bash({
			command:
				'echo $GIT_EDITOR $GIT_SEQUENCE_EDITOR $EDITOR $PAGER $GIT_PAGER $GIT_TERMINAL_PROMPT; echo $MANPAGER $GH_PAGER "[$AWS_PAGER]" $GCM_INTERACTIVE $SSH_ASKPASS $DEBIAN_FRONTEND $PIP_NO_INPUT $npm_config_fund; echo "${CI-unset}"; read line || echo no-stdin',
		}),
		fauxAssistantMessage("Done."),
	]);
	const ci = process.env.CI;
	delete process.env.CI;
	try {
		await h.session.prompt("check");
		assert.equal(
			text(toolResults(h.session)[0]),
			"true true true cat cat 0\ncat cat [] never false noninteractive 1 false\nunset\nno-stdin\n",
		);
	} finally {
		if (ci !== undefined) process.env.CI = ci;
		await h.close();
	}
});

test("a timeout moves a foreground command to the background, and kills a background one", async () => {
	const h = await harness([
		bash({ command: "sleep 1.5; echo late", timeout: "0.5" }),
		bash({ command: "tail -f /dev/null", run_in_background: true, timeout: 2 }),
		bash({ command: "tail -f /dev/null", run_in_background: true, timeout: 0.5 }),
		fauxAssistantMessage("Started."),
		fauxAssistantMessage("Read the ends."),
		fauxAssistantMessage("Read the rest."),
	]);
	try {
		await h.session.prompt("go");
		const results = toolResults(h.session);
		assert.match(
			text(results[0]),
			/^Still running after 0\.5s, so it continues in the background as task 1 /,
		);
		assert.match(text(results[1]), /\nIt is killed 2s after it started \(its timeout\)\.$/);
		// A deadline before the start check kills it while the call still waits.
		assert.equal(results[2].isError, true);
		assert.match(text(results[2]), /Command timed out after 0\.5 seconds/);
		await until(() => notices(h.session).join("\n").includes("killed after its 2s timeout"));
		assert.match(
			notices(h.session).join("\n"),
			/Background task 1 `sleep 1\.5; echo late` exited with code 0/,
		);
	} finally {
		await h.close();
	}
});

test("a one-shot run waits longer, says that tasks stop when it ends, and shutdown stops them", async () => {
	const h = await harness(
		[
			bash({ command: "sleep 1.5; echo built" }),
			bash({ command: "sleep 30", run_in_background: true }),
			fauxAssistantMessage("Done."),
		],
		{ mode: "print" },
	);
	let pid: number | undefined;
	try {
		await h.session.prompt("go");
		const [built, server] = toolResults(h.session);
		assert.equal(text(built), "built\n", "nothing to be notified of later, so the call waits");
		assert.match(
			text(server),
			/This run ends when you finish and stops background tasks still running then/,
		);
		pid = server.details.backgroundTask.pid;
		assert.ok(groupAlive(pid));
	} finally {
		await h.close();
	}
	assert.ok(!groupAlive(pid));
});

test("/tasks without a terminal answers in the transcript without waking the agent", async () => {
	const h = await harness([
		bash({ command: "sleep 30", run_in_background: true }),
		fauxAssistantMessage("Started."),
	]);
	try {
		await h.session.prompt("/tasks");
		assert.equal(notices(h.session).at(-1), "No background tasks.");
		await h.session.prompt("start the server");
		const calls = h.calls();
		await h.session.prompt("/tasks");
		const listing = h.session.messages.filter((message) => message.role === "custom").at(-1) as {
			display?: boolean;
			customType?: string;
			content: unknown;
		};
		// BB drops notifications, so the listing has to be a message it displays.
		assert.equal(listing.customType, "background-task");
		assert.equal(listing.display, true);
		assert.match(text(listing), /^1 {2}`sleep 30` {2}running for \d+s/);
		await h.session.prompt("/tasks stop 1");
		assert.equal(h.calls(), calls);
		assert.match(
			notices(h.session).at(-1) ?? "",
			/^The user stopped background task 1 `sleep 30`\./,
		);
		await h.session.prompt("/tasks");
		assert.match(notices(h.session).at(-1) ?? "", /^1 {2}`sleep 30` {2}was stopped after \d+s/);
		assert.equal(h.calls(), calls);
	} finally {
		await h.close();
	}
});

interface PanelSnapshot {
	version: number;
	source: string;
	tab?: { id: string; label: string; noun: string[]; order?: number };
	jobs?: Array<{
		id: string;
		title: string;
		status: string;
		badge?: string;
		actions?: Record<string, unknown>;
	}>;
	remove?: true;
}

interface PanelSeen {
	snapshots: PanelSnapshot[];
	act(jobId: string, action: string): Promise<Record<string, unknown>>;
}

/** Stand-in for the background-panel extension: records snapshots and sends actions. */
function panelStandIn(seen: PanelSeen) {
	return (pi: ExtensionAPI) => {
		let next = 0;
		pi.events.on("background-jobs:v1:snapshot", (message) => {
			seen.snapshots.push(message as PanelSnapshot);
		});
		seen.act = (jobId, action) =>
			new Promise((resolve) => {
				const requestId = `r${++next}`;
				const off = pi.events.on("background-jobs:v1:action-reply", (reply) => {
					if ((reply as { requestId: string }).requestId !== requestId) return;
					off();
					resolve(reply as Record<string, unknown>);
				});
				pi.events.emit("background-jobs:v1:action", {
					version: 1,
					requestId,
					source: "bash-enhanced",
					jobId,
					action,
				});
			});
		pi.on("session_start", () => {
			pi.events.emit("background-jobs:v1:capability", {
				supported: true,
				active: true,
				version: 1,
			});
		});
	};
}

test("tasks are published to the background panel, which can show their output and stop them", async () => {
	const tui = fakeTui([]);
	const seen: PanelSeen = { snapshots: [], act: async () => ({}) };
	const latest = () => seen.snapshots.at(-1);
	const h = await harness(
		[
			bash({
				command: "echo hello; sleep 30",
				description: "Serve the docs",
				run_in_background: true,
			}),
			fauxAssistantMessage("Started."),
		],
		{ mode: "tui", ui: tui.ui, extensions: [panelStandIn(seen)] },
	);
	try {
		assert.equal(latest()?.source, "bash-enhanced");
		assert.deepEqual(latest()?.tab, {
			id: "shell",
			label: "Shell",
			noun: ["shell", "shells"],
			order: 20,
		});
		assert.deepEqual(latest()?.jobs, []);

		const before = seen.snapshots.length;
		await h.session.prompt("start the server");
		assert.ok(seen.snapshots.length > before, "a new task is announced");
		const [job] = latest()?.jobs ?? [];
		assert.equal(job.title, "echo hello; sleep 30");
		assert.equal(job.status, "running");
		assert.deepEqual(job.actions, { stop: "kill", output: true });
		const output = (await seen.act(job.id, "output")) as {
			ok: boolean;
			output?: { heading?: string; text: string };
		};
		assert.equal(output.ok, true);
		assert.equal(output.output?.heading, "Serve the docs\n$ echo hello; sleep 30");
		assert.match(output.output?.text ?? "", /^hello\n/);
		assert.equal(tui.widgets.length, 0, "no widget above the editor");

		const calls = h.calls();
		assert.equal((await seen.act(job.id, "stop")).ok, true);
		await until(() => latest()?.jobs?.[0]?.status === "stopped");
		assert.deepEqual(latest()?.jobs?.[0]?.actions, { output: true }, "a stopped task has no kill");
		assert.equal(tui.notified.at(-1), "Stopped task 1");
		assert.equal(h.calls(), calls, "stopping does not wake the agent");
		assert.deepEqual(notices(h.session), [], "the model hears about it on its next turn");
		assert.equal((await seen.act("9", "output")).ok, false, "an unknown task is an error");
	} finally {
		await h.close();
	}
	assert.equal(latest()?.remove, true, "the source is withdrawn on shutdown");
});

test("a failed task's panel row carries its exit code as the badge", async () => {
	const seen: PanelSeen = { snapshots: [], act: async () => ({}) };
	const h = await harness(
		[
			// Longer than the 1s foreground wait, so it becomes a background task before failing.
			bash({ command: "sleep 1.5; exit 3", run_in_background: true }),
			fauxAssistantMessage("Started."),
		],
		{ mode: "tui", ui: fakeTui([]).ui, extensions: [panelStandIn(seen)] },
	);
	try {
		await h.session.prompt("run it");
		await until(() => seen.snapshots.at(-1)?.jobs?.[0]?.status === "failed");
		const job = seen.snapshots.at(-1)?.jobs?.[0];
		assert.equal(job?.badge, "exit 3");
	} finally {
		await h.close();
	}
});

test("in the TUI /tasks picks a task to show its output or stop it", async () => {
	const tui = fakeTui(["1", "Show output", "1", "Stop"]);
	const h = await harness(
		[
			bash({
				command: "echo hello; sleep 30",
				description: "Serve the docs",
				run_in_background: true,
			}),
			fauxAssistantMessage("Started."),
		],
		{ mode: "tui", ui: tui.ui },
	);
	try {
		await h.session.prompt("start the server");
		await h.session.prompt("/tasks");
		assert.match(tui.dialogs[0].options?.[0] ?? "", /^1 {2}running {2}\d+s {2}Serve the docs$/);
		assert.deepEqual(tui.dialogs[1].options, ["Show output", "Stop"]);
		assert.equal(tui.dialogs[2].kind, "editor");
		assert.match(tui.dialogs[2].text ?? "", /^\$ echo hello; sleep 30\n\nhello\n/);

		const calls = h.calls();
		await h.session.prompt("/tasks");
		assert.equal(tui.notified.at(-1), "Stopped task 1");
		assert.equal(h.calls(), calls, "stopping does not wake the agent");
		assert.deepEqual(notices(h.session), [], "the model hears about it on its next turn");
	} finally {
		await h.close();
	}
});

test("quitting stops the tasks; a reload keeps them for the next runtime", async () => {
	const h = await harness([
		bash({ command: "sleep 30", run_in_background: true }),
		fauxAssistantMessage("Started."),
	]);
	let pid: number | undefined;
	try {
		await h.session.prompt("start the server");
		pid = toolResults(h.session)[0].details.backgroundTask.pid;
	} finally {
		await h.close("reload");
	}
	try {
		assert.ok(groupAlive(pid));
		const next = await harness([fauxAssistantMessage("Listed.")], {
			sessionManager: h.session.sessionManager as SessionManager,
		});
		try {
			await next.session.prompt("/tasks");
			assert.match(notices(next.session).at(-1) ?? "", /^1 {2}`sleep 30` {2}running/);
		} finally {
			await next.close("quit");
		}
		assert.ok(!groupAlive(pid));
	} finally {
		try {
			process.kill(-(pid as number), "SIGKILL");
		} catch {
			// The task is gone already.
		}
	}
});

test("state.json tells other programs about the tasks, and a stop-<id> file stops one as the user", async () => {
	const previous = process.env.BB_THREAD_ID;
	process.env.BB_THREAD_ID = "thr_test";
	const h = await harness([
		bash({ command: "sleep 30", description: "Hold the port", run_in_background: true }),
		fauxAssistantMessage("Started."),
	]);
	try {
		await h.session.prompt("start it");
		const [result] = toolResults(h.session);
		const dir = dirname(result.details.backgroundTask.logPath);
		const read = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
		const state = read();
		assert.equal(state.bbThreadId, "thr_test");
		assert.equal(state.piPid, process.pid);
		assert.deepEqual(
			state.tasks.map((task: { id: number; description: string; status: string }) => [
				task.id,
				task.description,
				task.status,
			]),
			[[1, "Hold the port", "running"]],
		);
		const calls = h.calls();
		writeFileSync(join(dir, "stop-1"), "");
		await until(() => read().tasks[0].status === "killed");
		assert.ok(!existsSync(join(dir, "stop-1")), "the request is consumed");
		await until(() => notices(h.session).length === 1);
		assert.equal(h.calls(), calls, "a stop by the user does not wake the agent");
		assert.match(notices(h.session)[0], /^The user stopped background task 1 Hold the port\./);
	} finally {
		if (previous === undefined) delete process.env.BB_THREAD_ID;
		else process.env.BB_THREAD_ID = previous;
		await h.close();
	}
});

test("a message from the user ends a foreground wait early; the command keeps running", async () => {
	const h = await harness([
		// The timeout holds the call for 6s, so only the message can end the wait sooner.
		bash({ command: "sleep 3; echo slow", timeout: 6 }),
		fauxAssistantMessage("Reading your message."),
		fauxAssistantMessage("It ended."),
	]);
	try {
		const started = Date.now();
		const turn = h.session.prompt("go");
		await sleep(1500);
		await h.session.steer("one thing first");
		await turn;
		const first = toolResults(h.session)[0];
		assert.ok(Date.now() - started < 2800, `the first call took ${Date.now() - started}ms`);
		assert.match(
			text(first),
			/^Moved to the background early, as task 1 \(pid \d+\), to handle an incoming message; the command keeps running\./,
		);
		assert.equal(first.details.backgroundTask.status, "running");
		await until(() => notices(h.session).length > 0 && h.session.isStreaming === false);
		assert.match(
			notices(h.session)[0],
			/^Background task 1 `sleep 3; echo slow` exited with code 0/,
		);
	} finally {
		await h.close();
	}
});

test("a timeout longer than the default wait holds the call that long", async () => {
	const h = await harness([
		bash({ command: "sleep 1.5; echo done", timeout: 4 }),
		fauxAssistantMessage("Done."),
	]);
	try {
		await h.session.prompt("go");
		const [result] = toolResults(h.session);
		assert.equal(text(result), "done\n");
		assert.equal(result.details?.backgroundTask, undefined);
	} finally {
		await h.close();
	}
});

test("cwd runs the command in another directory; workdir is accepted too", async () => {
	const dir = mkdtempSync(join(tmpdir(), "session-"));
	const { mkdirSync } = await import("node:fs");
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "file"), "");
	const h = await harness(
		[
			bash({ command: "pwd", cwd: "sub" }),
			bash({ command: "pwd", workdir: join(dir, "sub") }),
			bash({ command: "pwd", cwd: "missing" }),
			bash({ command: "pwd", cwd: "file" }),
			fauxAssistantMessage("Done."),
		],
		{ dir },
	);
	try {
		await h.session.prompt("where");
		const results = toolResults(h.session).map(text);
		assert.equal(results[0], `${join(dir, "sub")}\n`);
		assert.equal(results[1], `${join(dir, "sub")}\n`);
		assert.equal(results[2], `Not run: the directory ${join(dir, "missing")} does not exist.`);
		assert.equal(results[3], `Not run: ${join(dir, "file")} is not a directory.`);
	} finally {
		await h.close();
	}
});

test("tasks that end close together are reported in one message", async () => {
	const h = await harness([
		// The second starts about a second after the first (run_in_background waits that long), so both end near 2.3s.
		bash({ command: "sleep 2.2; echo one", run_in_background: true }),
		bash({ command: "sleep 1.3; echo two >&2; exit 1", run_in_background: true }),
		fauxAssistantMessage("Both started."),
		fauxAssistantMessage("Read both."),
	]);
	try {
		await h.session.prompt("start both");
		await until(() => h.calls() === 4 && h.session.isStreaming === false);
		const all = notices(h.session);
		assert.equal(all.length, 1);
		assert.match(
			all[0],
			/^2 background tasks ended \(1 failed\)\.\n\nBackground task 1 `sleep 2\.2; echo one` exited with code 0[\s\S]*\n\nBackground task 2 `sleep 1\.3; echo two >&2; exit 1` exited with code 1/,
		);
		const message = h.session.messages.find((m) => m.role === "custom") as {
			details?: { failed?: boolean; tasks?: unknown[] };
		};
		assert.equal(message.details?.failed, true);
		assert.equal(message.details?.tasks?.length, 2);
	} finally {
		await h.close();
	}
});

test("exit 1 from grep is explained as a normal result, not an error", async () => {
	const h = await harness([
		bash({ command: "echo hay; echo needle | grep pin" }),
		bash({ command: "printf 'a\\n' > one; printf 'b\\n' > two; diff one two" }),
		bash({ command: "exit 1" }),
		fauxAssistantMessage("Done."),
	]);
	try {
		await h.session.prompt("search");
		const results = toolResults(h.session).map(text);
		assert.match(
			results[0],
			/`grep` exited with code 1: no matches\. A normal result, not an error\./,
		);
		assert.match(results[1], /`diff` exited with code 1: the inputs differ\./);
		assert.doesNotMatch(results[2], /A normal result/);
	} finally {
		await h.close();
	}
});

test("a backgrounded command reports a null exit code, its pid and log path while it runs", async () => {
	const structured: unknown[] = [];
	const h = await harness(
		[
			bash({ command: "sleep 8; echo done", run_in_background: true }),
			fauxAssistantMessage("Started."),
		],
		{ structuredResults: structured },
	);
	try {
		await h.session.prompt("run it");
		const s = structured[0] as Record<string, unknown>;
		assert.equal(s.running, true);
		assert.equal(s.exit_code, null);
		assert.equal(typeof s.pid, "number");
		assert.match(String(s.log_path), /task-1\.log$/);
	} finally {
		await h.close();
	}
});

test("the background notice says when a background command's timeout kills it", async () => {
	const h = await harness([
		bash({ command: "sleep 8", run_in_background: true, timeout: 300 }),
		fauxAssistantMessage("Started."),
	]);
	try {
		await h.session.prompt("run it");
		const [result] = toolResults(h.session);
		assert.match(text(result), /\nIt is killed 300s after it started \(its timeout\)\.$/);
	} finally {
		await h.close();
	}
});
