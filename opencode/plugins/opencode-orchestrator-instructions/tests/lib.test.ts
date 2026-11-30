import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ENTRY_KEY,
	ENTRY_SOURCE,
	defaultFile,
	expandHome,
	isUserFacingPrimary,
	readOrchestratorFile,
	resolveFile,
	stripEntry,
} from "../lib.ts";

function tempFile(content: string): string {
	const dir = mkdtempSync(join(tmpdir(), "opencode-orchestrator-instructions-"));
	const file = join(dir, "orchestrator.md");
	writeFileSync(file, content);
	return file;
}

describe("defaultFile / resolveFile", () => {
	test("default is agents/orchestrator.md under the real home", () => {
		expect(defaultFile("/home/user")).toBe("/home/user/dotfiles/agents/orchestrator.md");
	});

	test("unset and blank fall back to the default", () => {
		expect(resolveFile(undefined, "/home/user")).toEqual({
			path: "/home/user/dotfiles/agents/orchestrator.md",
		});
		expect(resolveFile("  ", "/home/user")).toEqual({
			path: "/home/user/dotfiles/agents/orchestrator.md",
		});
	});

	test("`~` expands against the given home", () => {
		expect(expandHome("~/notes.md", "/home/user")).toBe("/home/user/notes.md");
		expect(expandHome("~", "/home/user")).toBe("/home/user");
		expect(expandHome("/abs/~/keep", "/home/user")).toBe("/abs/~/keep");
		expect(resolveFile("~/notes.md", "/home/user")).toEqual({ path: "/home/user/notes.md" });
	});

	test("a relative path and a non-string are rejected", () => {
		expect("error" in resolveFile("dotfiles/agents/orchestrator.md")).toBe(true);
		expect("error" in resolveFile(3 as unknown as string)).toBe(true);
		expect("error" in resolveFile("a/relative.md", "/home/user")).toBe(true);
	});
});

describe("readOrchestratorFile", () => {
	test("missing file is a problem, not a crash", () => {
		const loaded = readOrchestratorFile(join(mkdtempSync(join(tmpdir(), "ooi-")), "absent.md"));
		expect(loaded.text).toBe("");
		expect(loaded.problem).toContain("not found");
	});

	test("blank content is a problem", () => {
		for (const content of ["", "   \n\t\n"]) {
			const loaded = readOrchestratorFile(tempFile(content));
			expect(loaded.text).toBe("");
			expect(loaded.problem).toBe("is empty");
		}
	});

	test("content is returned with trailing whitespace dropped", () => {
		const loaded = readOrchestratorFile(tempFile("# Orchestrator\n\nrule\n\n"));
		expect(loaded).toEqual({ text: "# Orchestrator\n\nrule" });
	});
});

describe("isUserFacingPrimary", () => {
	test("primary and visible agents qualify", () => {
		expect(isUserFacingPrimary({ mode: "primary" })).toBe(true);
		expect(isUserFacingPrimary({ mode: "primary", hidden: false })).toBe(true);
	});

	test("hidden, subagent, all-mode and missing agents do not", () => {
		expect(isUserFacingPrimary({ mode: "primary", hidden: true })).toBe(false);
		expect(isUserFacingPrimary({ mode: "subagent" })).toBe(false);
		expect(isUserFacingPrimary({ mode: "all" })).toBe(false);
		expect(isUserFacingPrimary({})).toBe(false);
		expect(isUserFacingPrimary(undefined)).toBe(false);
	});
});

describe("stripEntry", () => {
	const part = (sources: { key: string; text: string }[] | undefined) => ({
		text: sources ? sources.map((source) => source.text).join("\n\n") : "plain",
		metadata: sources ? { experimental: { instructions: sources } } : undefined,
	});

	test("our source is removed and the rest keeps the server's blank-line join", () => {
		const target = part([
			{ key: "api/other", text: "OTHER" },
			{ key: ENTRY_SOURCE, text: "ORCHESTRATOR" },
			{ key: "api/last", text: "LAST" },
		]);
		expect(stripEntry([target])).toBe(true);
		expect(target.text).toBe("OTHER\n\nLAST");
	});

	test("other parts and parts without our source are untouched", () => {
		const base = { text: "BASE PROMPT", metadata: undefined };
		const other = part([{ key: "api/other", text: "OTHER" }]);
		const plain = { text: "NO METADATA", metadata: undefined };
		expect(stripEntry([base, other, plain])).toBe(false);
		expect(base.text).toBe("BASE PROMPT");
		expect(other.text).toBe("OTHER");
		expect(plain.text).toBe("NO METADATA");
	});

	test("a hand-written metadata of another shape is ignored", () => {
		const target = { text: "TEXT", metadata: { experimental: { instructions: "not-an-array" } } };
		expect(stripEntry([target])).toBe(false);
		expect(target.text).toBe("TEXT");
	});

	test("the entry key is a valid OpenCode instruction entry key", () => {
		expect(ENTRY_KEY).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
		expect(ENTRY_SOURCE).toBe(`api/${ENTRY_KEY}`);
	});
});
