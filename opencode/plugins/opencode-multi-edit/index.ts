/**
 * opencode-multi-edit — Pi-style multi-edit as OpenCode's (v2) built-in `edit` tool.
 *
 * The built-in `edit` is updated in place (`editor.update("edit", …)`), so its name, permission
 * (`edit`) and options stay, and OpenCode's name-based model rules still apply: GPT models that get
 * `patch` instead of `edit` never see this tool.
 *
 * Input `{ path, edits: [{ oldText, newText }] }`: every oldText must match a unique, non-overlapping
 * region of the ORIGINAL file; all edits apply together in one write, or none do. Matching falls back
 * to ignoring trailing whitespace and typographic quotes/dashes/spaces; CRLF and a UTF-8 BOM are kept.
 *
 * Permissions follow the built-in: `external_directory` for a path outside the workspace, then `edit`
 * on the file with the diff as metadata (a failing edit still asks, without a diff, before it says why).
 *
 * Options (`plugins[].options`): enabled (default true).
 */
import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { applyEdits, EditError, prepareArguments, splitBom, type Edit } from "./edit.ts";

export interface Options {
	enabled?: boolean;
}

export const TOOL = "edit";

/**
 * `diff` is loaded lazily so a machine without `bun install` in this directory keeps the built-in
 * edit (logged once) instead of failing plugin load. Tests swap `importDiff`.
 */
type DiffModule = typeof import("diff");
export const deps = { importDiff: (): Promise<DiffModule> => import("diff") };
let diffModule: DiffModule | undefined;
const LOG = "[opencode-multi-edit]";

export const DESCRIPTION = [
	"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
	"Read output prefixes each line with its number, such as `1: `. Never include that prefix in oldText or newText; keep the exact indentation after it.",
].join("\n");

export const INPUT = {
	type: "object",
	properties: {
		path: { type: "string", description: "Path to the file to edit (relative or absolute)" },
		edits: {
			type: "array",
			minItems: 1,
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
			items: {
				type: "object",
				properties: {
					oldText: {
						type: "string",
						description:
							"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
					},
					newText: { type: "string", description: "Replacement text for this targeted edit." },
				},
				required: ["oldText", "newText"],
			},
		},
	},
	required: ["path", "edits"],
} as const;

/** The system-prompt line OpenCode adds for `edit` (agents without their own `system`) describes the stock schema. */
const STOCK_GUIDANCE = /^- Use the edit tool for targeted changes to existing text files\..*$/m;
export const GUIDANCE =
	"- Use the edit tool for targeted changes to existing text files. Batch changes to one file in a single call: each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.";

interface Invocation {
	sessionID: string;
	agent: string;
	messageID: string;
	id: string;
}

interface Target {
	absolute: string;
	/** Permission resource: workspace-relative inside the workspace, absolute outside. */
	resource: string;
	external?: { resource: string; save: string };
}

const slash = (value: string) => value.replaceAll("\\", "/");

function contains(parent: string, child: string) {
	const relative = path.relative(parent, child);
	return (
		relative === "" ||
		(!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
	);
}

function projectRoot(directory: string) {
	for (let current = directory; ; current = path.dirname(current)) {
		if (existsSync(path.join(current, ".git")) || existsSync(path.join(current, ".hg")))
			return current;
		if (path.dirname(current) === current) return undefined;
	}
}

/** Mirrors OpenCode's FileAccess.resolve for a file: `~` expansion, workspace or project worktree is internal. */
export function resolveTarget(
	location: { directory: string; project?: { directory?: string } },
	input: string,
): Target {
	const home = homedir();
	const expanded =
		input === "~" ? home : input.startsWith("~/") ? path.join(home, input.slice(2)) : input;
	const absolute = path.resolve(location.directory, expanded);
	const worktree = location.project?.directory
		? path.resolve(location.project.directory)
		: undefined;
	const internal =
		contains(location.directory, absolute) ||
		(worktree !== undefined &&
			worktree !== path.parse(worktree).root &&
			contains(worktree, absolute));
	if (internal)
		return { absolute, resource: slash(path.relative(location.directory, absolute) || ".") };
	const directory = path.dirname(absolute);
	return {
		absolute,
		resource: slash(absolute),
		external: {
			resource: slash(path.join(directory, "*")),
			save: slash(path.join(projectRoot(directory) ?? directory, "*")),
		},
	};
}

/** The `FileDiff.Info` OpenCode's TUI and permission prompts render. */
export function fileDiff(file: string, before: string, after: string) {
	const { createTwoFilesPatch, diffLines } = diffModule!;
	const counts = diffLines(before, after).reduce(
		(result, item) => ({
			additions: result.additions + (item.added ? (item.count ?? 0) : 0),
			deletions: result.deletions + (item.removed ? (item.count ?? 0) : 0),
		}),
		{ additions: 0, deletions: 0 },
	);
	return {
		file,
		patch: createTwoFilesPatch(file, file, before, after),
		status: "modified" as const,
		...counts,
	};
}

function validate(input: unknown): { path: string; edits: Edit[] } {
	const args = prepareArguments(input) as Record<string, unknown> | undefined;
	if (!args || typeof args.path !== "string" || args.path === "")
		throw new EditError("Edit tool input is invalid. path must be a non-empty string.");
	const edits = args.edits;
	if (!Array.isArray(edits) || edits.length === 0)
		throw new EditError("Edit tool input is invalid. edits must contain at least one replacement.");
	edits.forEach((edit, i) => {
		if (!edit || typeof edit.oldText !== "string" || typeof edit.newText !== "string")
			throw new EditError(
				`Edit tool input is invalid. edits[${i}] needs string oldText and newText.`,
			);
	});
	return { path: args.path, edits };
}

/**
 * Process-local per-file queue, so two edits of one file through this tool never interleave.
 * OpenCode's own FileMutation lock is not reachable from the plugin API.
 */
const queues = new Map<string, Promise<unknown>>();
function withFileLock<T>(file: string, run: () => Promise<T>): Promise<T> {
	const previous = queues.get(file) ?? Promise.resolve();
	const next = previous.then(run, run);
	const settled = next.then(
		() => {},
		() => {},
	);
	queues.set(file, settled);
	settled.then(() => {
		if (queues.get(file) === settled) queues.delete(file);
	});
	return next;
}

export default {
	id: "opencode-multi-edit",
	async setup(ctx: any) {
		const options = (ctx?.options ?? {}) as Options;
		if (options.enabled === false) return;
		try {
			diffModule = await deps.importDiff();
		} catch (error) {
			console.error(
				`${LOG} cannot load the "diff" package (run \`bun install\` in the plugin directory); keeping the built-in edit: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}

		const invocation = (call: Invocation) => ({
			sessionID: call.sessionID,
			agent: call.agent,
			source: { type: "tool", messageID: call.messageID, id: call.id },
		});

		async function execute(input: unknown, call: Invocation) {
			const { path: file, edits } = validate(input);
			const target = resolveTarget(ctx.location, file);
			if (target.external)
				await ctx.permission.assert({
					...invocation(call),
					action: "external_directory",
					resources: [target.external.resource],
					save: [target.external.save],
				});
			const authorize = (preview?: ReturnType<typeof fileDiff>) =>
				ctx.permission.assert({
					...invocation(call),
					action: "edit",
					resources: [target.resource],
					save: ["*"],
					...(preview ? { metadata: { files: [preview] } } : {}),
				});

			return withFileLock(target.absolute, async () => {
				const info = await stat(target.absolute).catch(() => undefined);
				if (!info) throw new EditError(`File not found: ${file}`);
				if (info.isDirectory()) throw new EditError(`Path is a directory, not a file: ${file}`);
				const raw = await readFile(target.absolute, "utf8");
				const { bom, text } = splitBom(raw);
				let result: ReturnType<typeof applyEdits>;
				try {
					result = applyEdits(text, edits, file);
				} catch (error) {
					// Like the built-in: say why only after edit approval, so a denied file reveals nothing.
					await authorize();
					throw error;
				}
				const diff = fileDiff(target.resource, text, result.final);
				await authorize(diff);
				// The prompt may wait on the user; never overwrite a change made meanwhile.
				const current = await readFile(target.absolute, "utf8").catch(() => undefined);
				if (current !== raw)
					throw new EditError(
						`${file} changed while waiting for approval; nothing was written. Read it again and redo the edit.`,
					);
				await writeFile(target.absolute, bom + result.final, "utf8");
				return {
					output: `Successfully replaced ${edits.length} block(s) in ${target.resource}.`,
					metadata: { files: [diff] },
				};
			});
		}

		let missing = false;
		/** True while the replacement is applied, so the hooks never touch some other `edit`. */
		let active = false;
		await ctx.tool.transform((editor: any) => {
			active = false;
			if (!editor.get(TOOL)) {
				// update() ignores missing IDs; say so instead of silently leaving no multi-edit.
				if (!missing)
					console.error(`${LOG} built-in "${TOOL}" tool is not registered; nothing to replace`);
				missing = true;
				return;
			}
			missing = false;
			active = true;
			editor.update(TOOL, (tool: any) => {
				tool.description = DESCRIPTION;
				tool.input = INPUT;
				tool.execute = execute;
			});
		});

		// Accept edits as a single object, legacy oldText/newText and OpenCode's oldString/newString before validation.
		// OpenCode's own input-repair hook runs first and drops undeclared keys from objects with
		// `additionalProperties: false`; INPUT leaves that out so these keys survive to this hook.
		await ctx.tool.hook?.("execute.before", (event: any) => {
			if (active && event.tool === TOOL) event.input = prepareArguments(event.input);
		});

		// OpenCode's base prompt describes the stock edit schema; describe this one instead.
		const guidance = (event: any) => {
			if (!active) return;
			const system = event?.system?.[0];
			if (!system || typeof system.text !== "string" || !event.tools || !(TOOL in event.tools))
				return;
			if (STOCK_GUIDANCE.test(system.text))
				event.system[0] = { ...system, text: system.text.replace(STOCK_GUIDANCE, GUIDANCE) };
		};
		for (const name of ["context", "compaction", "generate"])
			await ctx.session?.hook?.(name, guidance);
	},
};
