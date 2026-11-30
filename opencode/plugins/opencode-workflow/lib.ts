/**
 * Pure helpers for opencode-workflow: input validation, chain task rendering, child output
 * extraction and result formatting. No OpenCode context here, so tests need no mocks.
 */

export interface Step {
	key: string;
	agent: string;
	task: string;
	label?: string;
}

export type Mode = "chain" | "tasks" | "script";

export interface Plan {
	mode: Mode;
	/** Steps to run; empty for `script`, which names its own agents. */
	steps: Step[];
	/** The JavaScript source when `mode` is `script`. */
	script?: string;
}

export type StepStatus = "completed" | "failed" | "cancelled" | "timed_out" | "skipped";

export interface StepResult {
	key: string;
	agent: string;
	sessionID?: string;
	status: StepStatus;
	output: string;
}

export const DEFAULT_MAX_STEPS = 16;
/** Upper bound on a script's source; well above any real workflow, and refused early. */
export const MAX_SCRIPT_CHARS = 100_000;
export const PREVIOUS = "{previous}";
export const NO_TEXT = "(the step finished without a text response)";
export const CHILD_PREAMBLE =
	"You are a subagent spawned by another session as one step of a workflow.";

const KEY = /^[A-Za-z0-9_.-]{1,64}$/;

export class InputError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks the tool input and returns what to run. Throws InputError with a message for the model. */
export function validate(input: unknown, maxSteps = DEFAULT_MAX_STEPS): Plan {
	if (!isRecord(input))
		throw new InputError("Input must be an object with `chain`, `tasks` or `script`.");
	const given = ["chain", "tasks", "script"].filter((key) => input[key] !== undefined);
	if (given.length !== 1)
		throw new InputError(
			"Pass exactly one of `chain` (sequential), `tasks` (parallel) or `script` (JavaScript).",
		);
	if (input.script !== undefined) {
		const script = input.script;
		if (typeof script !== "string" || script.trim() === "")
			throw new InputError("`script` must be a non-empty JavaScript string.");
		if (script.length > MAX_SCRIPT_CHARS)
			throw new InputError(
				`\`script\` is ${script.length} characters; the limit is ${MAX_SCRIPT_CHARS}.`,
			);
		return { mode: "script", steps: [], script };
	}
	const mode: Mode = input.chain !== undefined ? "chain" : "tasks";
	const raw = input[mode];
	if (!Array.isArray(raw) || raw.length === 0)
		throw new InputError(`\`${mode}\` must be a non-empty array of steps.`);
	if (raw.length > maxSteps)
		throw new InputError(`\`${mode}\` has ${raw.length} steps; the limit is ${maxSteps}.`);
	const seen = new Set<string>();
	const steps = raw.map((item, index): Step => {
		const where = `${mode}[${index}]`;
		if (!isRecord(item))
			throw new InputError(`${where} must be an object with key, agent and task.`);
		const { key, agent, task, label } = item;
		if (typeof key !== "string" || !KEY.test(key))
			throw new InputError(
				`${where}.key must be 1-64 characters of letters, digits, '_', '.' or '-'.`,
			);
		if (seen.has(key))
			throw new InputError(`${where}.key "${key}" is used twice; keys must be unique.`);
		seen.add(key);
		if (typeof agent !== "string" || agent.trim() === "")
			throw new InputError(`${where}.agent must be a subagent name.`);
		if (typeof task !== "string" || task.trim() === "")
			throw new InputError(`${where}.task must be a non-empty string.`);
		if (label !== undefined && (typeof label !== "string" || label.trim() === ""))
			throw new InputError(`${where}.label must be a non-empty string when set.`);
		const extra = Object.keys(item).filter(
			(name) => !["key", "agent", "task", "label"].includes(name),
		);
		if (extra.length) throw new InputError(`${where} has unknown field(s): ${extra.join(", ")}.`);
		return {
			key,
			agent: agent.trim(),
			task,
			...(label !== undefined ? { label: label.trim() } : {}),
		};
	});
	if (mode === "chain" && steps[0].task.includes(PREVIOUS))
		throw new InputError(
			`chain[0].task uses ${PREVIOUS}, but the first step has no previous step.`,
		);
	return { mode, steps };
}

/**
 * The task a chain step's child receives. `{previous}` is replaced by the previous step's output;
 * a task without the placeholder gets every earlier output appended, keyed by step.
 */
export function renderChainTask(task: string, prior: readonly StepResult[]): string {
	if (prior.length === 0) return task;
	if (task.includes(PREVIOUS)) return task.split(PREVIOUS).join(prior[prior.length - 1].output);
	const blocks = prior.map(
		(result) => `<step key="${result.key}" agent="${result.agent}">\n${result.output}\n</step>`,
	);
	return `${task}\n\nOutputs of the earlier workflow steps:\n${blocks.join("\n")}`;
}

export function childTitle(step: Step): string {
	return `${step.label ?? step.key} · ${step.agent}`;
}

/** What `agent({ … })` and the members of `parallel([ … ])` accept; no `key`, the script has no use for one. */
export interface AgentSpec {
	agent: string;
	task: string;
	label?: string;
}

/** Validates one `agent({ agent, task, label? })` argument. Throws what the script will see. */
export function agentSpec(input: unknown, where = "agent"): AgentSpec {
	if (!isRecord(input))
		throw new Error(`${where}({ agent, task }) takes an object with an agent name and a task`);
	const { agent, task, label } = input;
	if (typeof agent !== "string" || agent.trim() === "")
		throw new Error(`${where}: "agent" must be a subagent name`);
	if (typeof task !== "string" || task.trim() === "")
		throw new Error(`${where}: "task" must be a non-empty string`);
	if (label !== undefined && (typeof label !== "string" || label.trim() === ""))
		throw new Error(`${where}: "label" must be a non-empty string when set`);
	return {
		agent: agent.trim(),
		task,
		...(label !== undefined ? { label: label.trim() } : {}),
	};
}

/** A script's `return` value as the result text: strings verbatim, everything else pretty JSON. */
export function renderScriptValue(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") return value;
	// The sandbox JSON round-trips every value, so a non-serializable one cannot come back from it.
	return JSON.stringify(value, null, 2) ?? "(not JSON-serializable)";
}

/** Final text of the last assistant message, joined the way OpenCode's own subagent report does. */
export function lastAssistantText(messages: readonly any[]): { text: string; error?: string } {
	const last = [...messages].reverse().find((message) => message?.type === "assistant");
	if (!last) return { text: NO_TEXT };
	const text = (Array.isArray(last.content) ? last.content : [])
		.filter(
			(part: any) => part?.type === "text" && typeof part.text === "string" && part.text.length > 0,
		)
		.map((part: any) => part.text)
		.join("\n\n");
	const error = last.error ? String(last.error.message ?? last.error.type ?? "error") : undefined;
	return { text: text || NO_TEXT, ...(error ? { error } : {}) };
}

/** The `state` OpenCode puts on its own `<background-result>` notice for a child that ended this way. */
export function noticeState(status: StepStatus): "completed" | "error" | "cancelled" | undefined {
	if (status === "completed") return "completed";
	if (status === "failed") return "error";
	if (status === "cancelled" || status === "timed_out") return "cancelled";
	return undefined;
}

export const STOPPED_LINE = "The user stopped this workflow.";

/**
 * Trailer of every workflow result: which child reported which notice state, and whether the
 * user stopped the call. It comes after all child output, so the hook reads the last one.
 */
const INDEX = /<workflow-index stopped="(true|false)">([^<]*)<\/workflow-index>\s*$/;

export interface ReportedIndex {
	stopped: boolean;
	children: Map<string, string>;
}

export function formatResults(mode: Mode, results: readonly StepResult[], stopped = false): string {
	const summary = summarize(results);
	const head = `Workflow (${mode}, ${results.length} step${results.length === 1 ? "" : "s"}): ${summary}.${stopNote(stopped)}`;
	return [head, ...results.map(stepBlock), indexTrailer(results, stopped)].join("\n\n");
}

/**
 * Result text of a `script` workflow: how the agent steps ended, the script's own output (its
 * `log()` calls and `console.*` lines), and the same trailer `formatResults` writes, so the context
 * hook dedupes the children's `<background-result>` notices exactly as it does for a chain.
 *
 * A failing script returns this text instead of throwing: an error result loses the content part the
 * hook reads the trailer from, so every child notice would arrive un-stubbed (i.e. twice).
 */
export function formatScriptResult(
	results: readonly StepResult[],
	script: {
		output?: string;
		logs: readonly string[];
		/** Log lines the output cap dropped (`log()` and `console.*` alike). */
		logsDropped?: number;
		stopped: boolean;
		error?: string;
	},
): string {
	const count = results.length;
	const summary = summarize(results);
	const head = [
		`Workflow script (${count} agent step${count === 1 ? "" : "s"})`,
		summary === "" ? "." : `: ${summary}.`,
		script.error === undefined ? "" : " The script did not finish; see the error below.",
		stopNote(script.stopped),
	].join("");
	const parts = [head];
	const logs = script.logs.filter((line) => line !== "");
	if (logs.length > 0) parts.push("<script_output>", ...logs, "</script_output>");
	if ((script.logsDropped ?? 0) > 0)
		parts.push(`[${script.logsDropped} script log line(s) dropped: output cap]`);
	if (script.error !== undefined) parts.push("Script error:", script.error);
	else if (script.output !== undefined && script.output !== "")
		parts.push("Output:", script.output);
	if (count > 0) parts.push(...results.map(stepBlock));
	parts.push(indexTrailer(results, script.stopped));
	return parts.join("\n\n");
}

function summarize(results: readonly StepResult[]): string {
	const counts = results.reduce<Record<string, number>>(
		(acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc),
		{},
	);
	return Object.entries(counts)
		.map(([status, count]) => `${count} ${status}`)
		.join(", ");
}

function stopNote(stopped: boolean): string {
	return stopped ? ` ${STOPPED_LINE} Do not continue it or start other work; end your turn.` : "";
}

function stepBlock(r: StepResult): string {
	const session = r.sessionID ? ` sessionID="${r.sessionID}"` : "";
	return `<step key="${r.key}" agent="${r.agent}" status="${r.status}"${session}>\n${r.output}\n</step>`;
}

function indexTrailer(results: readonly StepResult[], stopped: boolean): string {
	const index = results
		.filter((r) => r.sessionID && noticeState(r.status))
		.map((r) => `${r.sessionID}=${noticeState(r.status)}`)
		.join(" ");
	return `<workflow-index stopped="${stopped}">${index}</workflow-index>`;
}

/** Reads the trailer written by formatResults; undefined for any other text. */
export function parseIndex(text: string): ReportedIndex | undefined {
	const match = INDEX.exec(text);
	if (!match) return undefined;
	const children = new Map<string, string>();
	for (const pair of match[2].trim().split(/\s+/).filter(Boolean)) {
		const at = pair.lastIndexOf("=");
		if (at > 0) children.set(pair.slice(0, at), pair.slice(at + 1));
	}
	return { stopped: match[1] === "true", children };
}

/** Notice text that replaces the server's duplicate `<background-result>` for a child the tool already reported. */
export function dedupeStub(childID: string, state: string, stopped: boolean): string {
	const note = stopped
		? `${STOPPED_LINE} Do not continue it, retry it or take any other action; end your turn now.`
		: "Already reported in the workflow tool result.";
	return `<background-result kind="subagent" sessionID="${childID}" state="${state}">${note}</background-result>`;
}

/** OpenCode's permission rule match: last matching rule wins, `*` and `?` wildcards, default ask. */
export function evaluate(
	action: string,
	resource: string,
	rules: ReadonlyArray<{ action: string; resource: string; effect: string }> | undefined,
): string {
	const match = (input: string, pattern: string) => {
		let escaped = pattern
			.replaceAll("\\", "/")
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*/g, ".*")
			.replace(/\?/g, ".");
		if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`;
		return new RegExp(`^${escaped}$`, "s").test(input.replaceAll("\\", "/"));
	};
	return (
		(rules ?? []).findLast((rule) => match(action, rule.action) && match(resource, rule.resource))
			?.effect ?? "ask"
	);
}

/** Runs at most `limit` of the tasks at once, keeping result order. */
export async function mapLimited<T, R>(
	items: readonly T[],
	limit: number,
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = Array.from({ length: items.length });
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await run(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
	return results;
}
