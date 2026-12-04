/**
 * bash-enhanced: Pi's own bash tool that never holds the agent for long, after OpenCode's shell
 * tool. A command started with `run_in_background`, or still running after its wait (the timeout,
 * 60 s by default), keeps running as a numbered background task; the model gets its output so far,
 * keeps working or ends its turn, and gets a message when the task exits. There is nothing to poll
 * or wait with: the model stops a task with `kill`, and the user manages tasks with `/tasks`, the
 * background panel's Shell tab, or BB (through `state.json`).
 *
 * Everything the model reads about ended tasks flows through one channel ([`events.ts`](events.ts)):
 * exit messages, batched.
 */
import {
	existsSync,
	type FSWatcher,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	type AgentToolResult,
	type BashOperations,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	getShellConfig,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import {
	backgroundNotice,
	benignExit1Note,
	cleanOutput,
	endSummary,
	formatDuration,
	leadingSleepSeconds,
	listTasks,
	MIN_REFUSED_SLEEP_SECONDS,
	NO_POLL,
	quote,
	status,
	taskId,
	title,
} from "./format.ts";
import { type BatchDetails, type TaskDetails, taskDetails, TaskMessages } from "./events.ts";
import { publishJobs } from "./background-jobs.ts";
import { runCommand, type Task, TaskTable, removeStaleTables } from "./tasks.ts";

function secondsFromEnv(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** How long a command may hold the agent before it moves to the background, unless its timeout says otherwise. */
const WAIT_SECONDS = secondsFromEnv("PI_BASH_WAIT_SECONDS", 60);
/** The longest a timeout can hold the agent; also the wait of one-shot runs (print, JSON), which end with the reply. */
const MAX_WAIT_SECONDS = 600;
/** `run_in_background` still waits this long, so a command that fails at once reports it inline. */
const START_CHECK_MS = 1000;
/** At most this many tasks run at once; a command beyond that is refused. */
const MAX_RUNNING_TASKS = secondsFromEnv("PI_BASH_MAX_TASKS", 100);

/**
 * Commands run without a terminal; keep the ones that would open an editor, pager or prompt from
 * waiting forever, and quiet the progress bars and nags that only fill the output. CI, TERM, NO_COLOR
 * and the locale are left alone: they change how tests and snapshots behave.
 */
const NON_INTERACTIVE_ENV = {
	// Editors.
	GIT_EDITOR: "true",
	GIT_SEQUENCE_EDITOR: "true",
	EDITOR: "true",
	VISUAL: "true",
	// Pagers.
	PAGER: "cat",
	GIT_PAGER: "cat",
	MANPAGER: "cat",
	SYSTEMD_PAGER: "cat",
	GH_PAGER: "cat",
	BAT_PAGER: "cat",
	DELTA_PAGER: "cat",
	AWS_PAGER: "",
	LESS: "FRX",
	// Credential and confirmation prompts.
	GIT_TERMINAL_PROMPT: "0",
	GCM_INTERACTIVE: "never",
	SSH_ASKPASS: "false",
	GH_PROMPT_DISABLED: "1",
	DEBIAN_FRONTEND: "noninteractive",
	PIP_NO_INPUT: "1",
	TF_INPUT: "0",
	CLOUDSDK_CORE_DISABLE_PROMPTS: "1",
	COMPOSER_NO_INTERACTION: "1",
	// Progress bars and nags.
	npm_config_fund: "false",
	npm_config_audit: "false",
	npm_config_update_notifier: "false",
	PIP_DISABLE_PIP_VERSION_CHECK: "1",
	// Output reaches the log as it is written.
	PYTHONUNBUFFERED: "1",
};

const MESSAGE_TYPE = "background-task";
const TABLES = Symbol.for("pi.bash-enhanced.tables");
/** Where every Pi keeps its task directories; BB's pi-tasks plugin reads them. */
export const TASKS_ROOT = process.env.PI_BASH_TASKS_DIR || join(tmpdir(), "pi-bash-tasks");
/** In a task directory: the tasks for other programs to read, and their stop requests (`stop-<id>`). */
const STATE_FILE = "state.json";
const STOP_PREFIX = "stop-";

/** Task tables by session id, kept on globalThis so running tasks survive /reload. */
function tables(): Map<string, TaskTable> {
	const shared = globalThis as { [TABLES]?: Map<string, TaskTable> };
	shared[TABLES] ??= new Map();
	return shared[TABLES];
}

/**
 * The running tasks a plain `kill` command targets (`kill 123`, `kill -TERM -- -123`), so a task the
 * model stops on purpose ends as stopped instead of waking it with a failure. `kill -0` and `kill -l`
 * only look, and anything more than one `kill` is left alone.
 */
function killTargets(command: string, table: TaskTable): Task[] {
	const line = command.trim();
	if (!/^kill\s/.test(line) || /[|;&<>`$()\n]/.test(line)) return [];
	const words = line.split(/\s+/).slice(1);
	// The signal comes first: `-9`, `-TERM`, `-s TERM` or `-n 9`. `-0` and `-s 0` only check, `-l` lists.
	if (words[0] === "-s" || words[0] === "-n") words.splice(0, 2, `-${words[1]}`);
	if (words[0]?.startsWith("-") && words[0] !== "--") {
		const signal = words.shift() as string;
		if (/^-(0|l|L|-list)$/.test(signal)) return [];
	}
	if (words[0] === "--") words.shift();
	if (words.length === 0 || !words.every((word) => /^-?\d+$/.test(word))) return [];
	const pids = words.map((word) => Math.abs(Number(word)));
	return table.running().filter((task) => task.pid !== undefined && pids.includes(task.pid));
}

function textResult(text: string, isError = false): AgentToolResult<undefined> {
	return { content: [{ type: "text", text }], details: undefined, isError };
}

/** A bash call that ran nothing, with the structured fields the bash tool's output schema promises. */
function refusal(text: string): AgentToolResult<undefined> {
	return {
		...textResult(text, true),
		structuredContent: { output: text, truncated: false, exit_code: 1, wall_time_seconds: 0 },
	};
}

function seconds(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** `~` and paths relative to the session's directory, as the model writes them. */
function resolveDir(base: string, dir: string): string {
	const expanded =
		dir === "~" ? homedir() : dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
	return resolve(base, expanded);
}

/** Copy the first alias present onto `key`, then drop every alias. */
function alias(input: Record<string, unknown>, key: string, names: string[]): void {
	for (const name of names) {
		if (input[key] === undefined && input[name] !== undefined) input[key] = input[name];
		delete input[name];
	}
}

export default function bashImproved(pi: ExtensionAPI): void {
	if (process.platform === "win32") return;

	const base = createBashToolDefinition(process.cwd());
	const messages = new TaskMessages(pi, MESSAGE_TYPE);
	const bashParameters = Type.Object({
		command: Type.String({ description: "Bash command to execute" }),
		timeout: Type.Optional(
			Type.Number({
				description: `Seconds to wait before the command moves to the background (default ${WAIT_SECONDS}, at most ${MAX_WAIT_SECONDS}); it is not killed. With run_in_background: kill it this many seconds after it starts (leave it unset for servers)`,
			}),
		),
		run_in_background: Type.Optional(
			Type.Boolean({
				description:
					"Start the command in the background right away (returning after about 1s, with any startup error); you are notified when it exits. For servers, watchers and long builds",
			}),
		),
		description: Type.Optional(
			Type.String({
				description:
					'What the command does in 5-10 words, e.g. "Run the test suite"; the user sees it while the command runs',
			}),
		),
		cwd: Type.Optional(
			Type.String({
				description:
					"Directory to run the command in, absolute or relative to the session's directory; use it instead of `cd dir && …`",
			}),
		),
	});
	type BashParams = Static<typeof bashParameters>;

	interface State {
		id: string;
		table: TaskTable;
		ctx: ExtensionContext;
		shellPath?: string;
		commandPrefix?: string;
		watcher?: FSWatcher;
	}
	let state: State | undefined;

	/** The tasks in the dotfiles background panel's Shell tab. */
	const jobs = publishJobs(pi, {
		tasks: () => (state ? [...state.table.tasks.values()] : []),
		get: (id) => state?.table.get(id),
		stop: (task) => userStop(task, state?.ctx.mode === "tui"),
	});

	function attach(ctx: ExtensionContext): State {
		const id = ctx.sessionManager.getSessionId();
		messages.bind(ctx);
		if (state?.id === id) {
			state.ctx = ctx;
			return state;
		}
		let table = tables().get(id);
		if (!table) {
			// One directory per process: a restarted Pi on the same session must not share or delete it.
			removeStaleTables(TASKS_ROOT);
			table = new TaskTable(join(TASKS_ROOT, `${id.replace(/[^\w.-]/g, "_")}-${process.pid}`));
			tables().set(id, table);
		}
		let settings: SettingsManager | undefined;
		try {
			settings = SettingsManager.create(ctx.cwd, getAgentDir(), {
				projectTrusted: ctx.isProjectTrusted(),
			});
		} catch {
			// Fall back to Pi's default shell.
		}
		state?.watcher?.close();
		state = {
			id,
			table,
			ctx,
			shellPath: settings?.getShellPath(),
			commandPrefix: settings?.getShellCommandPrefix(),
		};
		state.watcher = watchStopRequests(state);
		table.bind({ ended: (task) => messages.ended(task), changed });
		return state;
	}

	function changed(): void {
		jobs.changed();
		if (state) writeState(state);
	}

	/** The tasks as JSON for other programs, such as BB's pi-tasks plugin; replaced atomically. */
	function writeState(current: State): void {
		const file = join(current.table.dir, STATE_FILE);
		try {
			writeFileSync(
				`${file}.tmp`,
				JSON.stringify({
					version: 1,
					piPid: process.pid,
					sessionId: current.id,
					bbThreadId: process.env.BB_THREAD_ID ?? null,
					cwd: current.ctx.cwd,
					updatedAt: Date.now(),
					tasks: [...current.table.tasks.values()].map(taskDetails),
				}),
				{ mode: 0o600 },
			);
			renameSync(`${file}.tmp`, file);
		} catch {
			// The directory is gone (shutdown); nothing to publish.
		}
	}

	/** Another program asks to stop a task by creating `stop-<id>` in the task directory. */
	function watchStopRequests(current: State): FSWatcher | undefined {
		const handle = (name: string | null) => {
			if (!name?.startsWith(STOP_PREFIX)) return;
			const path = join(current.table.dir, name);
			if (!existsSync(path)) return;
			rmSync(path, { force: true });
			const task = current.table.get(taskId(name.slice(STOP_PREFIX.length)) ?? 0);
			if (task?.running) void userStop(task, current.ctx.mode === "tui");
		};
		try {
			const watcher = watch(current.table.dir, (_event, name) => handle(name));
			watcher.on("error", () => {});
			watcher.unref();
			for (const name of readdirSync(current.table.dir)) handle(name);
			return watcher;
		} catch {
			return undefined;
		}
	}

	/** Text for the user, such as a `/tasks` answer outside the TUI: shown in the transcript without waking the agent. */
	function showToUser(text: string, details?: TaskDetails): void {
		pi.sendMessage(
			{ customType: MESSAGE_TYPE, content: text, display: true, details },
			{ triggerTurn: false },
		);
	}

	/** The user stopped a task (`/tasks`, the panel or BB): the model learns about it on its next turn, without being woken. */
	async function userStop(task: Task, tui: boolean): Promise<void> {
		if (!task.running) return;
		task.reported = true;
		await task.stop("stopped");
		const stopped = `The user stopped background task ${task.id} ${title(task)}.`;
		if (tui) {
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content: stopped, display: true, details: taskDetails(task) },
				{ deliverAs: "nextTurn" },
			);
			state?.ctx.ui.notify(`Stopped task ${task.id}`, "info");
		} else {
			showToUser(stopped, taskDetails(task));
		}
	}

	/** The bash result with notes after its output: where the command runs now, or why exit 1 is fine. */
	function withNotes<T>(
		result: AgentToolResult<T>,
		notes: {
			task?: Task;
			waitSeconds: number;
			oneShot: boolean;
			interrupted: boolean;
			benign?: string;
		},
	): AgentToolResult<T> {
		const { task } = notes;
		const lines: string[] = [];
		if (notes.benign) lines.push(notes.benign);
		if (task?.running)
			lines.push(backgroundNotice(task, notes.waitSeconds, notes.oneShot, notes.interrupted));
		if (lines.length === 0) return result;
		const text = result.content.find((part) => part.type === "text")?.text ?? "";
		// Pi's exit status stays the last line, after the notes.
		const exited = /\n*(Command exited with code \d+)$/.exec(text);
		const body = exited ? text.slice(0, exited.index) : text;
		const output = body === "(no output)" ? "" : body.trimEnd();
		const notice = exited ? `${lines.join("\n")}\n\n${exited[1]}` : lines.join("\n");
		const structured = result.structuredContent;
		const extra = task
			? {
					task_id: String(task.id),
					running: task.running,
					pid: task.pid,
					log_path: task.logPath,
					...(task.running ? { exit_code: null } : {}),
					...(task.exitSignal ? { signal: task.exitSignal } : {}),
					...(task.end === "timeout" || task.end === "stopped" || task.end === "shutdown"
						? { killed: true }
						: {}),
					...(task.end === "timeout" ? { timed_out: true } : {}),
				}
			: {};
		return {
			...result,
			content: [{ type: "text", text: output ? `${output}\n\n${notice}` : notice }],
			details: {
				...(result.details as object | undefined),
				...(task ? { backgroundTask: taskDetails(task) } : {}),
			} as T,
			// The guard admits only non-array JSON objects, so the spread never walks an array.
			structuredContent:
				structured && typeof structured === "object" && !Array.isArray(structured)
					? { ...(structured as Record<string, unknown>), ...extra }
					: structured,
		};
	}

	pi.registerTool({
		...base,
		description: `${base.description.replace(/\s*Optionally provide a timeout in seconds\.\s*$/, "")} A command still running after its timeout (default ${WAIT_SECONDS}s) is not killed: it moves to the background and keeps running, you get its output so far, and you are notified automatically, with its output, when it exits. run_in_background: true starts it in the background right away, for servers, watchers and long builds. Don't poll or sleep to wait for a background command; stop one with \`kill -- -<pid>\`.`,
		promptGuidelines: [
			`A bash command still running after its timeout (default ${WAIT_SECONDS}s) moves to the background and keeps running. ${NO_POLL} Start servers, watchers and long builds with run_in_background: true, give long commands a short description, and stop a background command you no longer need with the \`kill -- -<pid>\` its result names. Only a server the user wants left running should outlive your reply.`,
			"Don't cut output short out of habit (`… | head -50`): the tool truncates long output itself, saves the full output to a file it names, and the end of the output is usually what matters.",
			"Pass multi-line text to a command as a single-quoted string, not through a heredoc or `$(…)`.",
			"Use `cwd` to run a command in another directory instead of `cd dir && …`.",
			"Run a check as it is: don't append `; echo $?`, `|| true` or similar, because the result reports the exit status and that would hide a failure.",
			...(base.promptGuidelines ?? []),
		],
		parameters: bashParameters,
		outputSchema: Type.Object({
			...(base.outputSchema as ReturnType<typeof Type.Object>).properties,
			exit_code: Type.Union([Type.Number(), Type.Null()], {
				description: "Exit code of the command; null while it is still running in the background",
			}),
			task_id: Type.Optional(
				Type.String({ description: "ID of the background task the command now runs as" }),
			),
			running: Type.Optional(
				Type.Boolean({
					description:
						"The command is still running in the background; you are notified when it exits",
				}),
			),
			signal: Type.Optional(
				Type.String({ description: "Signal that ended the command, when one did" }),
			),
			killed: Type.Optional(
				Type.Boolean({
					description: "True when the task was stopped, timed out or killed at shutdown",
				}),
			),
			timed_out: Type.Optional(
				Type.Boolean({ description: "True when the task was killed by its timeout" }),
			),
			pid: Type.Optional(Type.Number({ description: "Process id of the task's process group" })),
			log_path: Type.Optional(Type.String({ description: "Path of the task's output log" })),
		}),
		// Models trained on other agents name the flag differently or send strings.
		prepareArguments(args: unknown): BashParams {
			if (!args || typeof args !== "object") return args as BashParams;
			const input = { ...(args as Record<string, unknown>) };
			alias(input, "command", ["cmd"]);
			alias(input, "run_in_background", ["background", "is_background", "runInBackground"]);
			alias(input, "cwd", ["workdir", "working_directory", "workingDirectory"]);
			if (typeof input.run_in_background === "string")
				input.run_in_background = input.run_in_background.trim().toLowerCase() === "true";
			if (input.run_in_background === null) delete input.run_in_background;
			if (
				typeof input.timeout === "string" &&
				input.timeout.trim() !== "" &&
				Number.isFinite(Number(input.timeout))
			) {
				input.timeout = Number(input.timeout);
			}
			if (input.timeout === null) delete input.timeout;
			if (input.description === null) delete input.description;
			if (input.cwd === null || (typeof input.cwd === "string" && input.cwd.trim() === ""))
				delete input.cwd;
			return input as BashParams;
		},
		async execute(toolCallId, params: BashParams, signal, onUpdate, ctx) {
			const current = attach(ctx);
			const label = params.command.trim();
			const background = params.run_in_background === true;
			const oneShot = ctx.mode === "print" || ctx.mode === "json";

			let dir = ctx.cwd;
			if (params.cwd) {
				dir = resolveDir(ctx.cwd, params.cwd.trim());
				let isDir = false;
				try {
					isDir = statSync(dir).isDirectory();
				} catch {
					return refusal(`Not run: the directory ${dir} does not exist.`);
				}
				if (!isDir) return refusal(`Not run: ${dir} is not a directory.`);
			}

			const slept = background ? undefined : leadingSleepSeconds(label);
			if (slept !== undefined && slept >= MIN_REFUSED_SLEEP_SECONDS) {
				const running = current.table.running();
				return refusal(
					[
						`Not run: \`sleep ${slept}\` would only hold you up.`,
						running.length > 0
							? `${NO_POLL} Running: ${running.map((task) => `${task.id} ${title(task, 40)}`).join(", ")}.`
							: "None of your background tasks is still running. If you are waiting on something outside them, use one bounded check such as `timeout 60 sh -c 'until <check>; do sleep 1; done'`.",
					].join("\n"),
				);
			}

			// A guard against runaway fan-outs: beyond this many running tasks, refuse politely.
			if (current.table.running().length >= MAX_RUNNING_TASKS)
				return refusal(
					`Not run: ${MAX_RUNNING_TASKS} background tasks are already running. Stop some with \`kill -- -<pid>\` before starting more.`,
				);

			// A message the user sends while the call waits should not wait for the command. One already
			// queued when the call starts does not count: a follow-up is only delivered once the agent
			// stops, so returning early for it would only make the model call again.
			const queuedAtStart = ctx.hasPendingMessages();
			const interrupt = () => !queuedAtStart && ctx.hasPendingMessages();

			// OpenCode's timeout: in the foreground it is the wait before the command moves to the
			// background; only a background command is killed by it.
			const timeoutSeconds = seconds(params.timeout);
			const waitSeconds = Math.min(
				timeoutSeconds ?? (oneShot ? MAX_WAIT_SECONDS : WAIT_SECONDS),
				MAX_WAIT_SECONDS,
			);
			const killAfter = background ? timeoutSeconds : undefined;

			// A task the model kills on purpose ends as stopped and sends no message.
			const targets = killTargets(label, current.table).filter((task) => task.end === undefined);
			for (const target of targets) {
				target.reported = true;
				target.end = "stopped";
			}

			let task: Task | undefined;
			let interrupted = false;
			let exitedWith: number | undefined;
			const operations: BashOperations = {
				async exec(command, _cwd, { onData, signal: execSignal, timeout, env }) {
					if (!existsSync(dir))
						throw new Error(
							`Working directory does not exist: ${dir}\nCannot execute bash commands.`,
						);
					const shell = getShellConfig(current.shellPath);
					const result = await runCommand(current.table, {
						command,
						label,
						description: params.description?.trim() || undefined,
						cwd: dir,
						env: { ...env, ...NON_INTERACTIVE_ENV },
						shell: shell.shell,
						args: shell.args,
						commandFromStdin: shell.commandTransport === "stdin",
						timeoutSeconds: seconds(timeout),
						waitMs: background ? START_CHECK_MS : waitSeconds * 1000,
						reason: background ? "requested" : "waited",
						signal: execSignal,
						interrupt,
						interruptAfterMs: START_CHECK_MS,
						onData,
					});
					if (result.kind === "exited") {
						exitedWith = result.exitCode;
						return { exitCode: result.exitCode };
					}
					task = result.task;
					interrupted = result.interrupted;
					return { exitCode: task.reason === "leftover" ? task.exitStatus() : 0 };
				},
			};
			const bash = createBashToolDefinition(dir, {
				operations,
				commandPrefix: current.commandPrefix,
				shellPath: current.shellPath,
			});
			let result: AgentToolResult<unknown>;
			try {
				result = await bash.execute(
					toolCallId,
					{ command: params.command, timeout: killAfter },
					signal,
					onUpdate,
					ctx,
				);
			} finally {
				// The kill did not happen (it failed or was aborted): the task's exit should still be reported.
				if (exitedWith !== 0)
					for (const target of targets)
						if (target.running) {
							target.reported = false;
							target.end = undefined;
						}
			}
			return withNotes(result, {
				task,
				waitSeconds,
				oneShot,
				interrupted,
				benign: exitedWith === 1 ? benignExit1Note(label) : undefined,
			}) as AgentToolResult<undefined>;
		},
	});

	pi.registerMessageRenderer<TaskDetails | BatchDetails>(
		MESSAGE_TYPE,
		(message, { expanded, outputPad }, theme) => {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
			const [first = "", ...rest] = text.split("\n");
			const head = theme.fg(message.details?.failed ? "error" : "success", first);
			const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
			box.addChild(
				new Text(
					expanded ? [head, ...rest.map((line) => theme.fg("toolOutput", line))].join("\n") : head,
					0,
					0,
				),
			);
			return box;
		},
	);

	pi.registerCommand("tasks", {
		description:
			"Manage background tasks: pick one to see its output or stop it; /tasks stop <id> stops one",
		handler: async (args, ctx) => {
			const current = attach(ctx);
			const all = [...current.table.tasks.values()].reverse();
			// BB runs Pi over RPC and drops notifications, so outside the TUI answers go into the transcript.
			const tui = ctx.mode === "tui";
			const answer = (text: string, level: "info" | "warning" = "info") =>
				tui ? ctx.ui.notify(text, level) : showToUser(text);
			const stopTask = (task: Task) =>
				task.running
					? userStop(task, tui)
					: answer(`Task ${task.id} already ${endSummary(task)}.`, "warning");
			const showOutput = async (task: Task) => {
				const output = cleanOutput(task.tail(64 * 1024), 500) || "(no output yet)";
				await ctx.ui.editor(
					`Task ${task.id} · ${status(task)} · ${title(task, 60)} · ${task.logPath}`,
					`$ ${task.label}\n\n${output}\n`,
				);
			};

			const [verb, target] = args.trim().split(/\s+/);
			if (verb) {
				const task = current.table.get(taskId(target ?? verb) ?? 0);
				if (!task) return answer(`No background task ${target ?? verb}.`, "warning");
				if (verb === "stop" || verb === "kill") return stopTask(task);
				return showOutput(task);
			}
			if (all.length === 0 || !ctx.hasUI) return answer(listTasks(all));

			const now = Date.now();
			const labels = all.map(
				(task) =>
					`${task.id}  ${status(task)}  ${formatDuration((task.endedAt ?? now) - task.startedAt)}  ${title(task, 60)}`,
			);
			const picked = await ctx.ui.select("Background tasks", labels);
			const task = picked === undefined ? undefined : all[labels.indexOf(picked)];
			if (!task) return;
			const action = await ctx.ui.select(
				`Task ${task.id} ${quote(task.label, 60)}`,
				task.running ? ["Show output", "Stop"] : ["Show output"],
			);
			if (action === "Stop") return stopTask(task);
			if (action === "Show output") return showOutput(task);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		writeState(attach(ctx));
		jobs.changed();
	});

	pi.on("session_shutdown", async (event) => {
		const current = state;
		state = undefined;
		jobs.dispose();
		const unsent = messages.drain().filter((task) => !task.reported);
		messages.dispose();
		if (!current) return;
		current.watcher?.close();
		if (event.reason === "reload") {
			// The next runtime binds the same table on its session_start; tasks that end meanwhile are queued,
			// and so are the ones this runtime had not reported yet.
			current.table.bind(undefined);
			current.table.requeue(unsent);
			return;
		}
		tables().delete(current.id);
		await current.table.stopAll();
		current.table.dispose();
	});
}
