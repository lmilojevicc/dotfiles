/**
 * The one channel that turns task lifecycles into messages to the model: exits, batched into one
 * message when they land close together, and the output lines a task's `notify` pattern matched
 * while it ran. Print and JSON runs that already finished get nothing: no one would read a new
 * turn.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { batchReport, cleanOutput, failed, status, title } from "./format.ts";
import type { Task } from "./tasks.ts";

/** Ended tasks within this long of the first one are reported in one message. */
const BATCH_MS = 500;
/** `notify` lines are batched this long into one message, capped per message, task and line. */
const NOTIFY_BATCH_MS = 200;
const NOTIFY_MAX_LINES = 50;
const NOTIFY_MAX_LINE_CHARS = 400;
const NOTIFY_MAX_NOTICES = 30;

/** What the model and other programs read about one task. */
export interface TaskDetails {
	id: number;
	label: string;
	description: string | undefined;
	pid: number | undefined;
	logPath: string;
	reason: Task["reason"];
	status: ReturnType<typeof status>;
	failed: boolean;
	exitCode: number | null;
	signal: string | null;
	startedAt: number;
	endedAt: number | null;
}

/** Several tasks that ended close together, in one message. */
export interface BatchDetails {
	tasks: TaskDetails[];
	failed: boolean;
}

export function taskDetails(task: Task): TaskDetails {
	return {
		id: task.id,
		label: task.label,
		description: task.description,
		pid: task.pid,
		logPath: task.logPath,
		reason: task.reason,
		status: status(task),
		failed: failed(task),
		exitCode: task.exitCode,
		signal: task.exitSignal,
		startedAt: task.startedAt,
		endedAt: task.endedAt ?? null,
	};
}

/** Sends the model its background-task messages: exits (batched) and `notify` lines. */
export class TaskMessages {
	private readonly pi: ExtensionAPI;
	private readonly type: string;
	private ctx: ExtensionContext | undefined;
	/** Ended tasks waiting to be reported together, and the timer that reports them. */
	private pending: Task[] = [];
	private flushTimer: NodeJS.Timeout | undefined;

	constructor(pi: ExtensionAPI, type: string) {
		this.pi = pi;
		this.type = type;
	}

	/** The session the messages go to; ended tasks that arrive before it are queued by the table. */
	bind(ctx: ExtensionContext): void {
		this.ctx = ctx;
	}

	/** A background task ended that the model did not wait for or stop. */
	ended(task: Task): void {
		if (task.reported || this.pending.includes(task)) return;
		this.pending.push(task);
		this.flushTimer ??= setTimeout(() => this.flush(), BATCH_MS);
	}

	/** Ended tasks not yet reported, for a reload to hand to the next runtime. */
	drain(): Task[] {
		return this.pending.splice(0);
	}

	private send(content: string, details: TaskDetails | BatchDetails): void {
		const { ctx } = this;
		if ((ctx?.mode === "print" || ctx?.mode === "json") && ctx.isIdle()) return;
		this.pi.sendMessage(
			{ customType: this.type, content, display: true, details },
			{ triggerTurn: true },
		);
	}

	private flush(): void {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		// A task the model read to its end (or waited for) in the meantime needs no message.
		const ended = this.pending.splice(0).filter((task) => !task.reported);
		if (ended.length === 0) return;
		for (const task of ended) task.reported = true;
		const details: TaskDetails | BatchDetails =
			ended.length === 1
				? taskDetails(ended[0])
				: { tasks: ended.map(taskDetails), failed: ended.some(failed) };
		this.send(batchReport(ended), details);
	}

	/**
	 * Send the output lines matching the task's `notify` pattern while it runs, so the model learns
	 * of a crash or of progress without polling. A task that matches too often is muted: the log
	 * keeps everything, and the exit message still comes.
	 */
	watch(task: Task, pattern: RegExp): void {
		let pending: string[] = [];
		let timer: NodeJS.Timeout | undefined;
		let notices = 0;
		const flush = () => {
			timer = undefined;
			if (pending.length === 0 || !task.running) {
				pending = [];
				return;
			}
			const lines = pending.splice(0, NOTIFY_MAX_LINES);
			notices++;
			this.send(
				`Background task ${task.id} ${title(task)} printed ${
					lines.length === 1 ? "a line" : `${lines.length} lines`
				} matching ${pattern}:\n${lines.join("\n")}`,
				taskDetails(task),
			);
			if (notices === NOTIFY_MAX_NOTICES && task.running)
				this.send(
					`Background task ${task.id} ${title(
						task,
					)} keeps printing matching lines; further matches are not reported. \`tasks output ${task.id}\` reads the log.`,
					taskDetails(task),
				);
		};
		task.watchLines((line) => {
			if (notices >= NOTIFY_MAX_NOTICES || !task.running) return;
			const clean = cleanOutput(line, 1).slice(0, NOTIFY_MAX_LINE_CHARS);
			if (!clean) return;
			pattern.lastIndex = 0;
			if (!pattern.test(clean)) return;
			pending.push(clean);
			if (pending.length >= NOTIFY_MAX_LINES) {
				clearTimeout(timer);
				flush();
			} else {
				timer ??= setTimeout(flush, NOTIFY_BATCH_MS);
			}
		});
		void task.ended.then(() => {
			clearTimeout(timer);
			pending = [];
		});
	}

	/** Stop reporting; ended tasks not yet sent are lost (the caller drains them first). */
	dispose(): void {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		this.pending = [];
	}
}
