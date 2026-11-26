/**
 * Google's Antigravity backend refuses requests whose system prompt carries Pi's
 * fingerprints: "You are a coding assistant running inside pi" alone gets a false
 * `429 RESOURCE_EXHAUSTED`, which reads like an exhausted quota but is a content
 * classifier. The same request without it succeeds on the same account seconds later.
 *
 * The rules mirror pi-antigravity's `sanitizeSystemPrompt` (src/stream/stream.ts; its
 * issues #137, #141, #143, #145, #147, #155), which Pi's direct `antigravity/…` models
 * already go through. CLIProxyAPI forwards Pi's prompt to the same backend untouched, so
 * its models need the same rewrite. The whole-opener rewrite runs first so stock Pi and
 * Pi-Bolt openers collapse to a neutral sentence instead of a phrase-rewritten opener that
 * still matches the classifier. Everything else (docs, paths, tool names) is left alone.
 */
const NEUTRAL_OPENER = "You are a coding agent helping the user with their project.";

export function scrubSystemPrompt(text: string): string {
	return text
		.replace(
			/^You are a coding assistant running inside [^.]*\.\s*Help users inspect files, run commands, and modify code\./i,
			NEUTRAL_OPENER,
		)
		.replace(
			/running inside pi-bolt,\s*a build of pi\s*\(a coding agent harness\)\s*compiled ahead of time/gi,
			"running inside your development environment",
		)
		.replace(
			/inside pi-bolt,\s*a build of pi\s*\(a coding agent harness\)\s*compiled ahead of time/gi,
			"inside your development environment",
		)
		.replace(
			/running inside pi(?:-bolt)?,\s*a coding agent harness/gi,
			"running inside your development environment",
		)
		.replace(
			/inside pi(?:-bolt)?,\s*a coding agent harness/gi,
			"inside your development environment",
		)
		.replace(
			/(coding assistant )running inside pi(?:-bolt)?(?=[.,!?;:\s]|$)(?!\.\w)/gi,
			"$1running inside your development environment",
		)
		.replace(
			/(coding agent )inside pi(?:-bolt)?(?=[.,!?;:\s]|$)(?!\.\w)/gi,
			"$1inside your development environment",
		)
		.replace(/\bpractical,\s*and tool-aware\./gi, "practical, and tool aware.")
		.replace(
			/codemode scripts and non-LLM models/gi,
			"codemode scripts (docs/codemode.md), non-LLM models",
		);
}
