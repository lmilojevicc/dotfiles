import assert from "node:assert/strict";
import test from "node:test";
import { scrubSystemPrompt } from "../prompt-scrub.ts";

test("replaces Pi's opener with a neutral sentence and keeps the rest", () => {
	const rest =
		"\n\n<docs>\nPi documentation: /home/u/.pi/agent/node_modules/@earendil-works/pi-coding-agent/README.md\n</docs>\nTools: pi-lens, mcp__pi_lens.";
	assert.equal(
		scrubSystemPrompt(
			`You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.${rest}`,
		),
		`You are a coding agent helping the user with their project.${rest}`,
	);
});

test("rewrites harness mentions later in the prompt", () => {
	assert.equal(
		scrubSystemPrompt("Note: you are running inside pi, a coding agent harness."),
		"Note: you are running inside your development environment.",
	);
	assert.equal(
		scrubSystemPrompt("A coding assistant running inside pi. Be brief."),
		"A coding assistant running inside your development environment. Be brief.",
	);
});

test("leaves prompts without Pi's fingerprints untouched", () => {
	const prompt = "You are a helpful agent. Read ~/.pi/agent/AGENTS.md and use pi-lens.";
	assert.equal(scrubSystemPrompt(prompt), prompt);
});
