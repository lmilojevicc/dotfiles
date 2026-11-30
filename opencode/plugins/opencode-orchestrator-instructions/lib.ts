/**
 * File handling and eligibility rules for opencode-orchestrator-instructions.
 *
 * The orchestrator text is contributed as one durable session instruction entry
 * (OpenCode 2.4.2: `session.instructions.entry.put`), which the server renders
 * into the session's instructions part after AGENTS.md. This module keeps the
 * parts that need no OpenCode: path resolution, reading the file, deciding which
 * agents count as user-facing primaries, and removing our source from a
 * compaction request's system text.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * Instruction entry key. The server rejects anything but
 * `^[a-z0-9][a-z0-9._-]*$` and namespaces the stored source as `api/<key>`.
 */
export const ENTRY_KEY = "orchestrator-instructions";
/** Our source's key inside a request's `metadata.experimental.instructions`. */
export const ENTRY_SOURCE = `api/${ENTRY_KEY}`;

/** The single source shared with Pi's APPEND_SYSTEM.md and bb's agent-instructions plugin. */
export function defaultFile(home: string = homedir()): string {
	return join(home, "dotfiles", "agents", "orchestrator.md");
}

export function expandHome(path: string, home: string = homedir()): string {
	return path.replace(/^~(?=\/|$)/, home);
}

/**
 * The orchestrator file from `options.file`: absolute or `~`-relative. The
 * plugin context exposes no config directory (`ctx.location.directory` is the
 * project), so a relative path would resolve against the server's cwd and is
 * rejected instead. Unset or blank means the default path.
 */
export function resolveFile(
	file: unknown,
	home: string = homedir(),
): { path: string } | { error: string } {
	if (file === undefined) return { path: defaultFile(home) };
	if (typeof file !== "string")
		return { error: `options.file must be a string; got ${JSON.stringify(file)}` };
	const trimmed = file.trim();
	if (!trimmed) return { path: defaultFile(home) };
	const path = expandHome(trimmed, home);
	if (!isAbsolute(path))
		return {
			error: `options.file must be absolute or start with ~ (relative paths would resolve against the server's cwd); got ${JSON.stringify(trimmed)}`,
		};
	return { path };
}

export interface Loaded {
	/** The text to contribute; empty when there is a problem. */
	text: string;
	/** Why the file contributes nothing, for the one warning. */
	problem?: string;
}

/** Reads the file. Trailing whitespace is dropped so the rendered block stays stable. */
export function readOrchestratorFile(path: string): Loaded {
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === "ENOENT") return { text: "", problem: "was not found" };
		return {
			text: "",
			problem: `could not be read (${error instanceof Error ? error.message : String(error)})`,
		};
	}
	const text = content.trimEnd();
	if (!text.trim()) return { text: "", problem: "is empty" };
	return { text };
}

export interface AgentShape {
	mode?: string;
	hidden?: boolean;
}

/**
 * User-facing primary agents only (`build`, `plan`, any custom `mode: primary`
 * agent that is not hidden). `mode: "all"` and subagents are not user-facing
 * primaries in the ticket's sense, and a hidden agent is not offered to the user.
 */
export function isUserFacingPrimary(agent: AgentShape | undefined): boolean {
	return agent?.mode === "primary" && agent.hidden !== true;
}

export interface SystemPartLike {
	readonly text: string;
	readonly metadata?: Record<string, unknown>;
}

export interface InstructionSource {
	key?: unknown;
	text?: unknown;
}

/**
 * Removes our source from a request's instruction text and keeps the rest
 * byte-identical (the server joins rendered sources with a blank line).
 *
 * Session instruction entries are per session, so the session's compaction
 * requests would otherwise carry the orchestrator text as well. The ticket wants
 * compaction requests clean; the hook that calls this runs only for compaction,
 * so the primary requests' prefix is never rewritten.
 *
 * Returns whether a part changed.
 */
export function stripEntry(parts: ReadonlyArray<SystemPartLike>): boolean {
	let stripped = false;
	for (const part of parts) {
		const experimental = part.metadata?.experimental as { instructions?: unknown } | undefined;
		const sources = experimental?.instructions;
		if (!Array.isArray(sources) || !sources.some((source) => source?.key === ENTRY_SOURCE))
			continue;
		const kept = (sources as InstructionSource[]).filter((source) => source?.key !== ENTRY_SOURCE);
		(part as { text: string }).text = kept
			.map((source) => source.text)
			.filter((text): text is string => typeof text === "string")
			.join("\n\n");
		stripped = true;
	}
	return stripped;
}
