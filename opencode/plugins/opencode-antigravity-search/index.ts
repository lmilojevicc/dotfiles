/**
 * opencode-antigravity-search — `google_search` tool for OpenCode (v2), backed by
 * Google Search grounding through the Antigravity backend.
 *
 * The engine and the standalone OAuth live in `claude/antigravity-search/lib`
 * (ported from pi-antigravity v0.15.0, MIT); this plugin only wires them up, so
 * both harnesses share one implementation, one login, and one credential store
 * (`~/.local/state/antigravity-search/auth.json`). Never touches Pi state.
 */
import { credentialsForSearch } from "../../../claude/antigravity-search/lib/auth.mjs";
import {
	executeAntigravitySearch,
	redactSecrets,
} from "../../../claude/antigravity-search/lib/search.mjs";
import type { AntigravityCredentials } from "../../../claude/antigravity-search/lib/auth.d.mts";

export const SEARCH_TOOL = "google_search";

const LOGIN_HINT =
	"No Antigravity credentials for antigravity-search. Sign in in-app with /antigravity-login, " +
	"or from a terminal: node ~/dotfiles/claude/antigravity-search/scripts/login.mjs";

export interface Options {
	enabled?: boolean;
}

interface Invocation {
	sessionID: string;
	agent: string;
	messageID: string;
	id: string;
}

export default {
	id: "opencode-antigravity-search",
	async setup(ctx: any) {
		const options = (ctx?.options ?? {}) as Options;
		if (options.enabled === false) return;

		await ctx.tool.transform((editor: any) => {
			editor.add({
				name: SEARCH_TOOL,
				options: { codemode: false },
				description: [
					"Search the web using Google Search via Antigravity Grounding. Returns a compact evidence brief with source citations.",
					"Use this whenever current, real-time information or web research is needed.",
					"Pass specific URLs into the urls array if you want the search engine to fetch and analyze specific pages.",
					"Set instruction to provide special research directives from the lead agent (e.g. 'focus on GitHub issues and benchmarks', 'ignore marketing announcements').",
				].join("\n"),
				input: {
					type: "object",
					properties: {
						query: { type: "string", description: "Search query or question." },
						instruction: {
							type: "string",
							description:
								"Specific directive or focus from the lead agent (e.g. 'focus on GitHub issues and benchmarks', 'ignore marketing announcements').",
						},
						urls: {
							type: "array",
							items: { type: "string" },
							description: "Optional specific URLs to fetch and analyze alongside the search.",
						},
						thinking: {
							type: "boolean",
							description: "Enable deeper thinking for complex analysis (default: false).",
						},
					},
					required: ["query"],
					additionalProperties: false,
				},
				execute: async (input: any, _call: Invocation) => {
					const query = typeof input?.query === "string" ? input.query : "";
					if (!query.trim()) throw new Error("Search query is required.");

					let credentials: AntigravityCredentials | null;
					try {
						credentials = await credentialsForSearch();
					} catch (error) {
						throw new Error(redactSecrets(error instanceof Error ? error.message : String(error)));
					}
					if (!credentials) throw new Error(LOGIN_HINT);

					const text = await executeAntigravitySearch({
						// The store keeps OAuth fields (access/refresh/expires); the wire call wants the bearer token.
						credentials: { token: credentials.access, projectId: credentials.projectId! },
						query,
						instruction: typeof input?.instruction === "string" ? input.instruction : undefined,
						urls: Array.isArray(input?.urls)
							? input.urls.filter((url: unknown) => typeof url === "string")
							: undefined,
						thinking: typeof input?.thinking === "boolean" ? input.thinking : undefined,
					});
					return { content: text };
				},
			});
		});
	},
};
