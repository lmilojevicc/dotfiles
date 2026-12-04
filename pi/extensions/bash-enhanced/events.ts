/**
 * The one channel that turns task lifecycles into messages to the model: exits, batched into one
 * message when they land close together. Print and JSON runs that already finished get nothing: no
 * one would read a new turn.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { batchReport, failed, status } from "./format.ts";
import type { Task } from "./tasks.ts";

/** Ended tasks within this long of the first one are reported in one message. */
const BATCH_MS = 500;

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

/** Sends the model its background-task messages: exits, batched. */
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

	/** A background task ended that no one stopped on purpose. */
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
		// A task stopped on purpose in the meantime needs no message.
		const ended = this.pending.splice(0).filter((task) => !task.reported);
		if (ended.length === 0) return;
		for (const task of ended) task.reported = true;
		const details: TaskDetails | BatchDetails =
			ended.length === 1
				? taskDetails(ended[0])
				: { tasks: ended.map(taskDetails), failed: ended.some(failed) };
		this.send(batchReport(ended), details);
	}

	/** Stop reporting; ended tasks not yet sent are lost (the caller drains them first). */
	dispose(): void {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		this.pending = [];
	}
}
