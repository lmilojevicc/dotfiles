/**
 * opencode-orchestrator-instructions — appends `agents/orchestrator.md` to root
 * sessions' system prompt in OpenCode v2 (CLI profile only).
 *
 * Pi parity: the main agent keeps the harness's own base prompt and gets the
 * orchestrator policy appended, while subagents get neither. Pi does it with
 * APPEND_SYSTEM.md, bb with its agent-instructions plugin; here it is a durable
 * session instruction entry (OpenCode 2.4.2 `session.instructions.entry.put`),
 * which the server renders into the instructions part *after* AGENTS.md. The
 * entry is written once per session, so every turn of a session sends the same
 * bytes and prompt caching keeps its prefix.
 *
 * Rules:
 * - Only sessions with no `parentID` (root) whose agent is a user-facing primary
 *   agent (`mode: primary`, not hidden) get the text. A session without an
 *   explicit agent runs the profile's default agent, which is a primary one.
 * - Children (built-in `subagent`, `workflow` steps, anything with a parent),
 *   title requests and compaction requests get nothing.
 * - No agent's prompt is replaced: base prompt and AGENTS.md are untouched.
 *
 * The file is read at setup and again for each session's first prompt, so a new
 * session always sees the file as it is on disk. A session keeps the text it was
 * seeded with until it ends, which is what keeps its cached prefix stable. A
 * missing, blank or unreadable file, or a relative `options.file`, logs one
 * warning and contributes nothing.
 *
 * Not inert: OpenCode (2.4.2) auto-loads every directory under
 * `<config dir>/plugins/`, so this runs in any profile whose plugins/ contains
 * it. The bb profile removes it with `"-opencode-orchestrator-instructions"`
 * (bb's agent-instructions plugin already appends the same file there).
 */

import { Plugin } from "@opencode/plugin";
import {
	ENTRY_KEY,
	isUserFacingPrimary,
	readOrchestratorFile,
	resolveFile,
	stripEntry,
} from "./lib.ts";

export interface Options {
	/**
	 * Orchestrator Markdown path, absolute or starting with `~`; a relative path
	 * is rejected (warns, contributes nothing). Default
	 * `~/dotfiles/agents/orchestrator.md`.
	 */
	file?: string;
}

const PREFIX = "[opencode-orchestrator-instructions]";

export default Plugin.define({
	id: "opencode-orchestrator-instructions",
	async setup(ctx) {
		const oneWarning = new Set<string>();
		const warn = (subject: string, message: string) => {
			if (oneWarning.has(subject)) return;
			oneWarning.add(subject);
			console.warn(`${PREFIX} ${message}`);
		};

		const options = (ctx.options ?? {}) as Options;
		const resolved = resolveFile(options.file);
		if ("error" in resolved) {
			warn("file", `${resolved.error}; no orchestrator text is added`);
			return;
		}
		const file = resolved.path;

		// Read now so a broken file warns at startup, then again for each session's first
		// prompt. A session that was already seeded never reads or puts again, so its
		// system text stays byte-identical across turns.
		let text = "";
		const load = (): string => {
			const loaded = readOrchestratorFile(file);
			if (loaded.problem)
				warn(loaded.problem, `${file} ${loaded.problem}; no orchestrator text is added`);
			text = loaded.text;
			return text;
		};
		load();

		// One decision per session: "contributed" once the entry is written, "skipped"
		// for children and non-primary agents. A session never gets a second put, so its
		// system text stays byte-identical across turns.
		const decided = new Map<string, "contributed" | "skipped">();

		await ctx.session.hook("prompt", async (input) => {
			const { sessionID } = input;
			if (decided.has(sessionID)) return;
			try {
				const session = await ctx.session.get({ sessionID });
				if (session.parentID) {
					decided.set(sessionID, "skipped");
					return;
				}
				// A session without an agent runs the profile's default agent (a primary one).
				if (session.agent) {
					let agent;
					try {
						agent = (await ctx.agent.get({ agentID: session.agent })).data;
					} catch {
						decided.set(sessionID, "skipped");
						return;
					}
					if (!isUserFacingPrimary(agent)) {
						decided.set(sessionID, "skipped");
						return;
					}
				}
				const value = load();
				if (!value) return;
				decided.set(sessionID, "contributed");
				try {
					await ctx.session.instructions.entry.put({ sessionID, key: ENTRY_KEY, value });
				} catch (error) {
					decided.delete(sessionID);
					throw error;
				}
			} catch (error) {
				warn(
					"put",
					`could not add the orchestrator text to a session: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		});

		// The entry belongs to the session, so its compaction requests would carry it too.
		// The ticket wants compaction clean; only this request is rewritten, never a
		// primary one (that would break the cached prefix).
		await ctx.session.hook("compaction", (input) => {
			stripEntry(input.system);
		});
	},
});
