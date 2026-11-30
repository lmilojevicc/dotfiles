/**
 * Process supervision for bash-enhanced: run a shell command, stop waiting for it after a budget
 * while it keeps running, and track it as a background task until its whole process group is gone.
 *
 * Every command runs in its own process group (spawned detached, like Pi's bash tool), so a task is
 * "running" while any process in that group lives, including ones the command started with `&`.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";

/** After the shell exits, how long processes it left behind may linger before they count as a background task. */
const LINGER_MS = 500;
/** Once the group is gone, pipes that stay quiet this long count as drained. */
const IDLE_MS = 200;
/** Once the group is gone, stop reading pipes that an escaped process (setsid) keeps writing to after this long. */
const DRAIN_MS = 1000;
const MAX_LOG_BYTES = 64 * 1024 * 1024;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Ended tasks kept for `tasks` and `wait`. */
const KEEP_ENDED = 20;

/** Why a task ended: on its own, its timeout, a stop request, or session shutdown. */
export type TaskEnd = "exit" | "timeout" | "stopped" | "shutdown";

/**
 * Why a command moved to the background: it outlived the wait, the model asked for it, or it exited
 * but left processes running in its group.
 */
export type BackgroundReason = "waited" | "requested" | "leftover";

export interface TaskSpec {
	/** Text passed to the shell (may include Pi's command prefix). */
	command: string;
	/** The command as the model wrote it, used in messages. */
	label: string;
	/** What the command does, in a few words, for the user; the model's `description`, if it gave one. */
	description?: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	shell: string;
	args: string[];
	/** The shell reads the command from stdin instead of argv. */
	commandFromStdin?: boolean;
	/** Kill the command this many seconds after it started. */
	timeoutSeconds?: number;
}

export function groupAlive(pgid: number | undefined): boolean {
	if (!pgid) return false;
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		void promise.then(() => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}

export class Task {
	/** Task ID, assigned when the task moves to the background; 0 while in the foreground. */
	id = 0;
	readonly label: string;
	readonly description: string | undefined;
	readonly cwd: string;
	readonly pid: number | undefined;
	readonly startedAt = Date.now();
	readonly timeoutSeconds: number | undefined;
	logPath: string;
	reason: BackgroundReason | undefined;
	backgroundedAt: number | undefined;
	endedAt: number | undefined;
	shellExitedAt: number | undefined;
	exitCode: number | null = null;
	exitSignal: NodeJS.Signals | null = null;
	end: TaskEnd | undefined;
	spawnError: Error | undefined;
	/** The model already has this task's final result, so it gets no message when the task ends. */
	reported = false;
	/** Tool calls waiting on this task. A task that ends while watched counts as reported. */
	watchers = 0;
	/** Log offset up to which the model has read the output (`tasks output`). */
	readOffset = 0;
	/** Receives complete output lines written after `watchLines` was called. */
	private onLine: ((line: string) => void) | undefined;
	private lineCarry = "";
	/** Set when watching starts mid-line: the first complete line is the tail of an older one. */
	private dropNextLine = false;
	/** Decodes chunk by chunk, holding a multi-byte character split across chunks. */
	private decoder = new StringDecoder("utf8");
	readonly ended: Promise<void>;

	/** Receives output while a tool call waits in the foreground. */
	sink: ((chunk: Buffer) => void) | undefined;
	/** Foreground hooks, cleared when the task moves to the background. */
	onLinger: (() => void) | undefined;
	onDeadline: (() => void) | undefined;
	/** Set by the table. */
	onEnd: ((task: Task) => void) | undefined;

	private readonly child: ChildProcess;
	private fd: number | undefined;
	private logBytes = 0;
	private openStreams = 2;
	private lastDataAt = Date.now();
	private groupGoneAt: number | undefined;
	private lingered = false;
	private timer: NodeJS.Timeout | undefined;
	private deadline: NodeJS.Timeout | undefined;
	private resolveEnded!: () => void;

	constructor(spec: TaskSpec, logPath: string) {
		this.label = spec.label;
		this.description = spec.description;
		this.cwd = spec.cwd;
		this.logPath = logPath;
		this.timeoutSeconds = spec.timeoutSeconds;
		this.ended = new Promise((resolve) => {
			this.resolveEnded = resolve;
		});
		this.fd = openSync(logPath, "a", 0o600);
		try {
			this.child = spawn(
				spec.shell,
				spec.commandFromStdin ? spec.args : [...spec.args, spec.command],
				{
					cwd: spec.cwd,
					env: spec.env,
					detached: true,
					stdio: [spec.commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
				},
			);
		} catch (error) {
			this.discardLog();
			throw error;
		}
		this.pid = this.child.pid;
		if (spec.commandFromStdin) {
			this.child.stdin?.on("error", () => {});
			this.child.stdin?.end(spec.command);
		}
		for (const stream of [this.child.stdout, this.child.stderr]) {
			stream?.on("data", (chunk: Buffer) => this.write(chunk));
			stream?.once("close", () => {
				this.openStreams--;
				this.check();
			});
		}
		this.child.once("error", (error) => {
			this.spawnError ??= error;
			this.finish();
		});
		this.child.once("exit", (code, signal) => {
			this.exitCode = code;
			this.exitSignal = signal;
			this.shellExitedAt = Date.now();
			this.check();
		});
		if (spec.timeoutSeconds !== undefined) {
			this.deadline = setTimeout(
				() => (this.onDeadline ? this.onDeadline() : void this.stop("timeout")),
				Math.min(spec.timeoutSeconds * 1000, MAX_TIMER_MS),
			);
		}
	}

	get running(): boolean {
		return this.endedAt === undefined;
	}

	/** Exit status in shell terms: the shell's code, or 128 + signal number. */
	exitStatus(): number {
		if (this.exitCode !== null) return this.exitCode;
		if (this.exitSignal) return 128 + (osConstants.signals[this.exitSignal] ?? 0);
		return 1;
	}

	signal(signal: NodeJS.Signals): void {
		if (!this.pid) return;
		try {
			process.kill(-this.pid, signal);
		} catch {
			// The group is already gone.
		}
	}

	/** Signal the process group and wait for it to end, escalating to SIGKILL after the grace period. */
	async stop(end: TaskEnd, signal: NodeJS.Signals = "SIGTERM", graceMs = 2000): Promise<void> {
		if (!this.running) return;
		this.end ??= end;
		this.signal(signal);
		if (signal !== "SIGKILL" && !(await settlesWithin(this.ended, graceMs))) this.signal("SIGKILL");
		// A process that escaped the group can keep the pipes open; stop tracking after one more second.
		if (!(await settlesWithin(this.ended, 1000))) this.finish();
	}

	/** The last `maxBytes` of the log, starting at a line boundary. */
	tail(maxBytes = 8192): string {
		let fd: number | undefined;
		try {
			fd = openSync(this.logPath, "r");
			const size = fstatSync(fd).size;
			const start = Math.max(0, size - maxBytes);
			const buffer = Buffer.alloc(size - start);
			readSync(fd, buffer, 0, buffer.length, start);
			const text = buffer.toString("utf8");
			return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
		} catch {
			return "";
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}

	/**
	 * Output written since the last call (the first call returns everything), at most `maxBytes` of it:
	 * when more arrived, the oldest part is skipped and `skipped` says how many bytes.
	 */
	unread(maxBytes = 16 * 1024): { text: string; skipped: number } {
		let fd: number | undefined;
		try {
			fd = openSync(this.logPath, "r");
			const size = fstatSync(fd).size;
			const start = Math.max(this.readOffset, size - maxBytes);
			const buffer = Buffer.alloc(Math.max(0, size - start));
			readSync(fd, buffer, 0, buffer.length, start);
			const skipped = start - this.readOffset;
			this.readOffset = size;
			const text = buffer.toString("utf8");
			return { text: skipped > 0 ? text.slice(text.indexOf("\n") + 1) : text, skipped };
		} catch {
			return { text: "", skipped: 0 };
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}

	/** Log bytes from `offset` on, at most `maxBytes`, and the offset reading stopped at. */
	readFrom(offset: number, maxBytes = 1024 * 1024): { text: string; end: number } {
		let fd: number | undefined;
		try {
			fd = openSync(this.logPath, "r");
			const size = fstatSync(fd).size;
			const start = Math.max(offset, size - maxBytes);
			const buffer = Buffer.alloc(Math.max(0, size - start));
			readSync(fd, buffer, 0, buffer.length, start);
			return { text: buffer.toString("utf8"), end: size };
		} catch {
			return { text: "", end: offset };
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}

	/**
	 * The last `maxBytes` of the log, read without marking them (`tasks peek`), and how many bytes
	 * the model has not read yet.
	 */
	peek(maxBytes = 16 * 1024): { text: string; unread: number } {
		let fd: number | undefined;
		try {
			fd = openSync(this.logPath, "r");
			const size = fstatSync(fd).size;
			const start = Math.max(0, size - maxBytes);
			const buffer = Buffer.alloc(Math.max(0, size - start));
			readSync(fd, buffer, 0, buffer.length, start);
			const text = buffer.toString("utf8");
			return {
				text: start > 0 ? text.slice(text.indexOf("\n") + 1) : text,
				unread: Math.max(0, size - this.readOffset),
			};
		} catch {
			return { text: "", unread: 0 };
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}

	markRead(): void {
		this.readOffset = this.logBytes;
	}

	/** Call `onLine` for every complete output line written after the output already written. */
	watchLines(onLine: (line: string) => void): void {
		this.onLine = onLine;
		this.lineCarry = "";
		this.decoder = new StringDecoder("utf8");
		this.dropNextLine = !this.logEndsAtNewline();
	}

	/** Whether the log so far ends at a line boundary, so the next byte starts a new line. */
	private logEndsAtNewline(): boolean {
		let fd: number | undefined;
		try {
			fd = openSync(this.logPath, "r");
			const size = fstatSync(fd).size;
			if (size === 0) return true;
			const last = Buffer.alloc(1);
			readSync(fd, last, 0, 1, size - 1);
			return last[0] === 10;
		} catch {
			return true;
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}

	moveLog(path: string): void {
		try {
			renameSync(this.logPath, path);
			this.logPath = path;
		} catch {
			// Keep the old name.
		}
	}

	discardLog(): void {
		this.closeLog();
		try {
			unlinkSync(this.logPath);
		} catch {
			// Already gone.
		}
	}

	private write(chunk: Buffer): void {
		this.lastDataAt = Date.now();
		this.sink?.(chunk);
		if (this.fd === undefined) return;
		try {
			if (this.logBytes + chunk.length > MAX_LOG_BYTES) {
				writeSync(
					this.fd,
					`\n[log stopped at ${MAX_LOG_BYTES / 1024 / 1024} MB; later output is discarded]\n`,
				);
				this.closeLog();
				return;
			}
			writeSync(this.fd, chunk);
			this.logBytes += chunk.length;
			this.feedLines(chunk);
		} catch {
			this.closeLog();
		}
	}

	private closeLog(): void {
		if (this.fd === undefined) return;
		try {
			closeSync(this.fd);
		} catch {
			// Nothing to do.
		}
		this.fd = undefined;
	}

	/** Splits output into complete lines for `watchLines`, keeping a bounded unfinished-line carry. */
	private feedLines(chunk: Buffer): void {
		if (!this.onLine) return;
		const lines = (this.lineCarry + this.decoder.write(chunk)).split("\n");
		this.lineCarry = lines.pop() ?? "";
		// A single line may be megabytes long; keep only its end, which is where the match usually is.
		if (this.lineCarry.length > 64 * 1024) this.lineCarry = this.lineCarry.slice(-64 * 1024);
		for (const line of lines) {
			if (this.dropNextLine) {
				this.dropNextLine = false;
				continue;
			}
			if (line) this.onLine(line);
		}
	}

	/** Called whenever the shell exits or a pipe closes, then polled until the task has ended. */
	private check = (): void => {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (!this.running || this.shellExitedAt === undefined) return;
		const now = Date.now();
		if (groupAlive(this.pid)) {
			this.groupGoneAt = undefined;
			if (!this.lingered && now - this.shellExitedAt >= LINGER_MS) {
				this.lingered = true;
				this.onLinger?.();
			}
		} else {
			this.groupGoneAt ??= now;
			const quiet = now - Math.max(this.lastDataAt, this.shellExitedAt) >= IDLE_MS;
			if (this.openStreams === 0 || quiet || now - this.groupGoneAt >= DRAIN_MS) {
				this.finish();
				return;
			}
		}
		this.timer = setTimeout(this.check, now - this.shellExitedAt < 2000 ? 50 : 1000);
	};

	private finish(): void {
		if (!this.running) return;
		this.endedAt = Date.now();
		clearTimeout(this.timer);
		clearTimeout(this.deadline);
		this.child.stdout?.destroy();
		this.child.stderr?.destroy();
		this.closeLog();
		if (this.onLine) {
			this.lineCarry += this.decoder.end();
			// A carry left from before watching started is the tail of an older line, not a new one.
			if (this.lineCarry && !this.dropNextLine) this.onLine(this.lineCarry);
		}
		this.onLine = undefined;
		this.end ??= "exit";
		if (this.watchers > 0) this.reported = true;
		this.resolveEnded();
		this.onEnd?.(this);
	}
}

export interface TaskEvents {
	/** A background task ended for any reason other than session shutdown. */
	ended(task: Task): void;
	/** A task moved to the background or a background task ended. */
	changed(): void;
}

/**
 * Remove task directories (`<name>-<pid>`) of Pi processes that are gone without cleaning up, for
 * example after `kill -9`. A directory whose process still runs, or might, is left alone.
 */
export function removeStaleTables(root: string): void {
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return;
	}
	for (const name of names) {
		const pid = Number(/-(\d+)$/.exec(name)?.[1]);
		if (!pid || pid === process.pid) continue;
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH")
				rmSync(join(root, name), { recursive: true, force: true });
		}
	}
}

/** All commands of one session: the ones still running in the foreground and the background tasks. */
export class TaskTable {
	nextId = 1;
	readonly dir: string;
	readonly tasks = new Map<number, Task>();
	private readonly live = new Set<Task>();
	private seq = 0;
	private events: TaskEvents | undefined;
	private queued: Task[] = [];

	constructor(dir: string) {
		this.dir = dir;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		process.on("exit", this.onProcessExit);
	}

	/** Deliver events to a new runtime, including any task that ended while none was bound (during a reload). */
	bind(events: TaskEvents | undefined): void {
		this.events = events;
		if (!events) return;
		for (const task of this.queued.splice(0)) events.ended(task);
		events.changed();
	}

	/** Hand ended tasks back to be delivered when the next runtime binds (a reload with deliveries pending). */
	requeue(tasks: Task[]): void {
		this.queued.push(...tasks);
	}

	start(spec: TaskSpec): Task {
		const task = new Task(spec, join(this.dir, `run-${++this.seq}.log`));
		this.live.add(task);
		task.onEnd = (ended) => {
			this.live.delete(ended);
			if (!ended.id) return;
			if (ended.end !== "shutdown") {
				if (this.events) this.events.ended(ended);
				else this.queued.push(ended);
			}
			this.events?.changed();
		};
		return task;
	}

	background(task: Task, reason: BackgroundReason): void {
		task.id = this.nextId++;
		task.reason = reason;
		task.backgroundedAt = Date.now();
		task.sink = undefined;
		task.onLinger = undefined;
		task.onDeadline = undefined;
		task.moveLog(join(dirname(task.logPath), `task-${task.id}.log`));
		// The model saw the output so far in the bash result; `tasks output` starts after it.
		task.markRead();
		this.tasks.set(task.id, task);
		const ended = [...this.tasks.values()].filter((other) => !other.running);
		for (const old of ended.slice(0, Math.max(0, ended.length - KEEP_ENDED)))
			this.tasks.delete(old.id);
		this.events?.changed();
	}

	get(id: number): Task | undefined {
		return this.tasks.get(id);
	}

	running(): Task[] {
		return [...this.tasks.values()].filter((task) => task.running);
	}

	/** Stop every command, foreground or background, without reporting them as ended. */
	async stopAll(): Promise<void> {
		await Promise.all([...this.live].map((task) => task.stop("shutdown", "SIGTERM", 1000)));
	}

	dispose(): void {
		process.off("exit", this.onProcessExit);
		rmSync(this.dir, { recursive: true, force: true });
	}

	/** Pi is exiting without a session shutdown (killed by a signal, or BB stopped it): leave nothing behind. */
	private onProcessExit = (): void => {
		for (const task of this.live) task.signal("SIGKILL");
		rmSync(this.dir, { recursive: true, force: true });
	};
}

export interface RunOptions extends TaskSpec {
	/** How long to wait for the command before it moves to the background. */
	waitMs: number;
	/** Recorded on the task when it moves to the background after `waitMs`. */
	reason: "waited" | "requested";
	signal?: AbortSignal;
	/**
	 * Polled while the call waits: true moves the command to the background at once (the user sent a
	 * message that should not wait for it). Not checked before `interruptAfterMs`, so a command that
	 * fails straight away still reports inline.
	 */
	interrupt?: () => boolean;
	interruptAfterMs?: number;
	onData: (chunk: Buffer) => void;
}

/** How often `interrupt` is polled. */
export const INTERRUPT_POLL_MS = 250;

export type RunResult =
	| { kind: "exited"; exitCode: number }
	| { kind: "background"; task: Task; interrupted: boolean };

/**
 * Run a command and wait for it in the foreground for at most `waitMs`. A command still running then,
 * or one that exited but left processes in its group, keeps running as a background task.
 * Abort and the timeout kill it while it is in the foreground and reject like Pi's bash operations
 * (`aborted`, `timeout:<seconds>`); after that the timeout stops the background task.
 */
export function runCommand(table: TaskTable, options: RunOptions): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		let task: Task;
		try {
			task = table.start(options);
		} catch (error) {
			reject(error);
			return;
		}
		let waiting = true;
		let poll: NodeJS.Timeout | undefined;
		const release = () => {
			waiting = false;
			clearTimeout(timer);
			clearInterval(poll);
			options.signal?.removeEventListener("abort", onAbort);
			task.sink = undefined;
			task.onLinger = undefined;
			task.onDeadline = undefined;
		};
		const toBackground = (reason: BackgroundReason, interrupted = false) => {
			if (!waiting) return;
			release();
			table.background(task, reason);
			resolve({ kind: "background", task, interrupted });
		};
		const kill = (end: TaskEnd, error: Error) => {
			if (!waiting) return;
			release();
			void task.stop(end, "SIGKILL").then(() => {
				task.discardLog();
				reject(error);
			});
		};
		const onAbort = () => kill("stopped", new Error("aborted"));
		task.sink = options.onData;
		task.onLinger = () => toBackground("leftover");
		task.onDeadline = () => kill("timeout", new Error(`timeout:${options.timeoutSeconds}`));
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(
			() => toBackground(options.reason),
			Math.min(options.waitMs, MAX_TIMER_MS),
		);
		const { interrupt } = options;
		if (interrupt) {
			const after = task.startedAt + (options.interruptAfterMs ?? 0);
			poll = setInterval(() => {
				if (Date.now() >= after && interrupt()) toBackground(options.reason, true);
			}, INTERRUPT_POLL_MS);
		}
		void task.ended.then(() => {
			if (!waiting) return;
			release();
			task.discardLog();
			if (task.spawnError) reject(task.spawnError);
			else resolve({ kind: "exited", exitCode: task.exitStatus() });
		});
	});
}
