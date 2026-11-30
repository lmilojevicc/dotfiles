/**
 * The grammar of `tasks`, the background-task control surface, with two entrances: the `tasks`
 * tool (schema-validated) and the `tasks` command typed into bash, which the extension answers
 * itself so it shows as an ordinary bash command in Pi and in BB. Both share one parser, so a
 * model trained on either surface gets the same answers.
 */

/** Longest wait of `tasks wait`, in seconds; without a --timeout the wait ends when the task exits. */
export const MAX_WAIT_SECONDS = 600;

export type Control =
	| { verb: "list" }
	| { verb: "output" | "stop" | "peek"; id: string }
	| { verb: "wait"; id?: string; timeout: number }
	| { verb: "usage"; error?: string };

export const USAGE = [
	"usage: tasks                              list background tasks",
	"       tasks output <id>                  what it printed since you last saw its output",
	"       tasks peek <id>                    its recent output, without marking it read",
	"       tasks wait <id> [--timeout <secs>]  wait for it to exit (no timeout means until it does; at most " +
		MAX_WAIT_SECONDS +
		"s)",
	"       tasks wait                         wait for the next task to exit (at most " +
		MAX_WAIT_SECONDS +
		"s)",
	"       tasks stop <id>                    stop it (SIGTERM, then SIGKILL after 2s)",
].join("\n");

/** Shell syntax that makes a command more than one `tasks` call; such commands run in the shell instead. */
const COMPOUND = /[|;&<>`$(){}\n\\'"*?]/;

/**
 * The `tasks` call a bash command consists of, if it is one. A leading `cd <dir> &&` is allowed, since
 * models prefix it out of habit. Anything else (pipes, other commands) returns undefined and runs in the
 * shell, where a stand-in `tasks` explains that it only works as a command of its own.
 */
export function parseControl(command: string): Control | undefined {
	const line = command.trim().replace(/^cd\s+[^\s;&|]+\s*&&\s*/, "");
	if (!/^tasks(\s|$)/.test(line) || COMPOUND.test(line)) return undefined;
	const words = line.split(/\s+/).slice(1);
	let verb = words.shift() ?? "list";
	if (/^(%|#)?\d+$/.test(verb)) {
		words.unshift(verb);
		verb = "output";
	}
	if (verb === "kill") verb = "stop";
	if (verb === "ls") verb = "list";
	if (verb === "list")
		return words.length === 0
			? { verb }
			: { verb: "usage", error: "tasks list takes no arguments" };
	if (verb === "help" || verb === "--help" || verb === "-h") return { verb: "usage" };
	if (verb !== "output" && verb !== "wait" && verb !== "stop" && verb !== "peek")
		return { verb: "usage", error: `tasks: unknown command ${verb}` };

	let id: string | undefined;
	let timeout: number | undefined;
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		const flag = /^(?:--timeout|-t)(?:=(.*))?$/.exec(word);
		if (flag) {
			const value = flag[1] ?? words[++i];
			timeout = Number(value);
			if (verb !== "wait" || value === undefined || !Number.isFinite(timeout) || timeout <= 0) {
				return {
					verb: "usage",
					error: `tasks ${verb}: bad option ${word}${flag[1] === undefined && value !== undefined ? ` ${value}` : ""}`,
				};
			}
		} else if (id === undefined) {
			id = word;
		} else {
			return { verb: "usage", error: `tasks ${verb}: unexpected ${word}` };
		}
	}
	if (verb !== "wait") {
		if (id === undefined) return { verb: "usage", error: `tasks ${verb} needs a task id` };
		return { verb, id };
	}
	// Without an id, the wait ends when the next task exits.
	return { verb, id, timeout: Math.min(timeout ?? MAX_WAIT_SECONDS, MAX_WAIT_SECONDS) };
}

/**
 * A command that starts with `tasks` but goes on (`tasks stop 1; sleep 1; ss -ltn`): the `tasks` part
 * would only reach the stand-in and do nothing while the rest runs, so the whole command is refused.
 */
export function startsWithCompoundTasks(command: string): boolean {
	const line = command.trim().replace(/^cd\s+[^\s;&|]+\s*&&\s*/, "");
	return /^tasks(\s|$)/.test(line) && COMPOUND.test(line);
}

/**
 * The `tasks` tool's arguments as a Control, tolerating the shapes models send: verbs under
 * `verb` or `action`, an id as number or any of its spellings, a wait timeout in seconds, and —
 * from models that put the whole invocation in one field — a `command` string parsed by the same
 * grammar as the bash command.
 */
export function toolControl(input: Record<string, unknown>): Control {
	const command = input.command ?? input.cmd;
	if (typeof command === "string" && command.trim()) {
		const line = command.trim().replace(/^tasks\s+/i, "");
		const parsed = parseControl(`tasks ${line}`);
		if (parsed && parsed.verb !== "usage") return parsed;
		return { verb: "usage", error: `tasks: ${command.trim()} is not a tasks call` };
	}
	let verb = input.verb ?? input.action ?? input.operation;
	if (typeof verb === "string") verb = verb.trim().toLowerCase();
	if (verb === undefined || verb === "") verb = input.id === undefined ? "list" : "output";
	if (verb === "kill") verb = "stop";
	if (verb === "ls") verb = "list";
	if (verb === "read" || verb === "show") verb = "output";
	if (verb === "list") return { verb: "list" };
	if (verb === "usage" || verb === "help") return { verb: "usage" };
	if (verb !== "output" && verb !== "wait" && verb !== "stop" && verb !== "peek")
		return { verb: "usage", error: `tasks: unknown command ${String(verb)}` };
	const rawId = input.id ?? input.task ?? input.task_id;
	const id = taskId(rawId);
	if (verb !== "wait" && id === undefined)
		return { verb: "usage", error: `tasks ${verb} needs a task id` };
	if (verb !== "wait") return { verb, id: String(rawId) };
	const rawTimeout = input.timeout ?? input.wait_timeout;
	const timeout = Number(rawTimeout);
	if (rawTimeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
		const shown = JSON.stringify(rawTimeout) ?? "an unusable value";
		return { verb: "usage", error: `tasks wait: bad timeout ${shown}` };
	}
	return {
		verb: "wait",
		id: id === undefined ? undefined : String(rawId),
		timeout: Math.min(timeout || MAX_WAIT_SECONDS, MAX_WAIT_SECONDS),
	};
}

/** A task id as models write it: `3`, `%3`, `#3` or `task-3`. */
export function taskId(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isInteger(value) && value > 0 ? value : undefined;
	if (typeof value !== "string") return undefined;
	const id = Number(value.trim().replace(/^(%|#|task[-_ ]?)/i, ""));
	return Number.isInteger(id) && id > 0 ? id : undefined;
}

/** Stand-in for `tasks` on the shell's PATH, reached only when `tasks` is part of a larger command. */
export const SHIM = `#!/bin/sh
echo "tasks: run the tasks tool, or the tasks command on its own (such as \\\`tasks output 3\\\`); it does not work in pipelines, scripts or after other commands." >&2
exit 2
`;
