import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.ts";
import {
	applyRules,
	compileRules,
	defaultConfigPath,
	expandHome,
	readBlacklistConfig,
	resolveConfigFile,
	type ModelListEditor,
} from "../lib.ts";

function tempFile(content: string): string {
	const dir = mkdtempSync(join(tmpdir(), "opencode-model-blacklist-"));
	const file = join(dir, "model-blacklist.json");
	writeFileSync(file, content);
	return file;
}

function collect(): { warnings: string[]; warn: (message: string) => void } {
	const warnings: string[] = [];
	return { warnings, warn: (message) => warnings.push(message) };
}

class FakeEditor implements ModelListEditor {
	models: { id: string; providerID: string; enabled: boolean }[];
	constructor(refs: string[]) {
		this.models = refs.map((ref) => {
			const slash = ref.indexOf("/");
			return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1), enabled: true };
		});
	}
	list(providerID?: string) {
		return this.models.filter((m) => providerID === undefined || m.providerID === providerID);
	}
	update(providerID: string, modelID: string, update: (model: { enabled: boolean }) => void) {
		const model = this.models.find((m) => m.providerID === providerID && m.id === modelID);
		if (model) update(model);
	}
	/** Enabled refs: what OpenCode's model.list would show. */
	refs() {
		return this.models.filter((m) => m.enabled).map((m) => `${m.providerID}/${m.id}`);
	}
}

describe("readBlacklistConfig", () => {
	test("missing file warns once and hides nothing", () => {
		const { warnings, warn } = collect();
		const config = readBlacklistConfig(
			join(mkdtempSync(join(tmpdir(), "omb-")), "absent.json"),
			warn,
		);
		expect(config).toEqual({ providers: {}, global: [] });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("not found");
	});

	test("invalid JSON and non-object roots warn and hide nothing", () => {
		for (const content of ["{ nope", "[1,2]", "null"]) {
			const { warnings, warn } = collect();
			expect(readBlacklistConfig(tempFile(content), warn)).toEqual({ providers: {}, global: [] });
			expect(warnings).toHaveLength(1);
		}
	});

	test("invalid entries are skipped, inert keys ignored", () => {
		const { warnings, warn } = collect();
		const config = readBlacklistConfig(
			tempFile(
				JSON.stringify({
					providers: { _example: ["x"], alpha: ["ok-*", 3, "", "!", "3.8+"], beta: "not-array" },
					global: ["*-preview"],
				}),
			),
			warn,
		);
		expect(config).toEqual({ providers: { alpha: ["ok-*"] }, global: ["*-preview"] });
		expect(warnings.length).toBe(5);
	});
});

describe("matching (Pi semantics)", () => {
	const rules = compileRules({
		providers: {
			"openai-codex": ["*"],
			"claude-bridge": ["!claude-{opus,sonnet,haiku}->=5.5*"],
			alpha: ["gpt-*", "!gpt-6*"],
		},
		global: ["*claude-{opus,sonnet,haiku}-<5.5*", "*gpt-<6*", "*-disabled"],
	});

	test("provider wildcard hides everything on that provider only", () => {
		expect(rules.isBlocked("openai-codex", "gpt-6.1")).toBe(true);
		expect(rules.isBlocked("other", "gpt-6.1")).toBe(false);
	});

	test("version comparisons and braces", () => {
		expect(rules.isBlocked("other", "claude-opus-4-8")).toBe(true);
		expect(rules.isBlocked("other", "anthropic/claude-sonnet-5")).toBe(true);
		expect(rules.isBlocked("other", "claude-opus-5-5-high")).toBe(false);
		expect(rules.isBlocked("other", "gpt-5.6-luna")).toBe(true);
		expect(rules.isBlocked("other", "gpt-15")).toBe(false);
		expect(rules.isBlocked("other", "gpt-oss-120b")).toBe(false);
	});

	test("negation gates only its provider; plain patterns win", () => {
		expect(rules.isBlocked("claude-bridge", "claude-opus-5-5")).toBe(false);
		expect(rules.isBlocked("claude-bridge", "some-other-model")).toBe(true);
		expect(rules.isBlocked("other", "some-other-model")).toBe(false);
		expect(rules.isBlocked("alpha", "gpt-6-sol")).toBe(true);
	});

	test("case-insensitive full-string match", () => {
		expect(rules.isBlocked("other", "Foo-DISABLED")).toBe(true);
		expect(rules.isBlocked("other", "foo-disabled-2")).toBe(false);
	});

	test("applyRules disables exactly the blocked models", () => {
		const editor = new FakeEditor([
			"openai-codex/gpt-6.1",
			"claude-bridge/claude-opus-5-5",
			"claude-bridge/claude-opus-4-8",
			"other/gpt-6.1",
			"other/gpt-5.6",
			"other/x-disabled",
		]);
		const hidden = applyRules(editor, rules);
		expect(editor.refs()).toEqual(["claude-bridge/claude-opus-5-5", "other/gpt-6.1"]);
		expect(hidden).toHaveLength(4);
		expect(editor.models).toHaveLength(6);
	});
});

describe("paths", () => {
	test("default path and ~ expansion", () => {
		expect(defaultConfigPath("/h")).toBe("/h/dotfiles/pi/model-blacklist.json");
		expect(expandHome("~/a.json", "/h")).toBe("/h/a.json");
		expect(expandHome("/abs/~/a.json", "/h")).toBe("/abs/~/a.json");
	});
});

describe("resolveConfigFile", () => {
	test("unset or blank uses the default path", () => {
		expect(resolveConfigFile(undefined, "/h")).toEqual({
			path: "/h/dotfiles/pi/model-blacklist.json",
		});
		expect(resolveConfigFile("  ", "/h")).toEqual({ path: "/h/dotfiles/pi/model-blacklist.json" });
	});

	test("absolute and ~ paths are accepted", () => {
		expect(resolveConfigFile("/etc/bl.json", "/h")).toEqual({ path: "/etc/bl.json" });
		expect(resolveConfigFile(" ~/bl.json ", "/h")).toEqual({ path: "/h/bl.json" });
	});

	test("relative paths and non-strings are rejected", () => {
		for (const file of [
			"bl.json",
			"./bl.json",
			"../pi/model-blacklist.json",
			"~user/bl.json",
			42,
		]) {
			const result = resolveConfigFile(file, "/h");
			expect("error" in result).toBe(true);
		}
		const relative = resolveConfigFile("pi/model-blacklist.json", "/h");
		expect("error" in relative && relative.error).toContain("absolute or start with ~");
	});
});

describe("plugin setup", () => {
	function fakeCtx(options: unknown) {
		const transforms: ((editor: ModelListEditor) => void)[] = [];
		const ctx = {
			options,
			model: {
				transform: async (cb: (editor: ModelListEditor) => void) => {
					transforms.push(cb);
					return { dispose: async () => {} };
				},
			},
		};
		return { ctx, transforms };
	}

	test("filters through ctx.model.transform with options.file", async () => {
		const file = tempFile(JSON.stringify({ providers: { p: ["bad-*"] }, global: [] }));
		const { ctx, transforms } = fakeCtx({ file });
		await plugin.setup(ctx as never);
		expect(transforms).toHaveLength(1);
		const editor = new FakeEditor(["p/bad-1", "p/good", "q/bad-1"]);
		transforms[0]!(editor);
		expect(editor.refs()).toEqual(["p/good", "q/bad-1"]);
	});

	test("missing file: no transform, no throw", async () => {
		const { ctx, transforms } = fakeCtx({ file: join(tmpdir(), "omb-definitely-missing.json") });
		await plugin.setup(ctx as never);
		expect(transforms).toHaveLength(0);
	});

	test("relative options.file: warns, no transform, never reads cwd", async () => {
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (message: string) => warnings.push(message);
		try {
			const { ctx, transforms } = fakeCtx({ file: "model-blacklist.json" });
			await plugin.setup(ctx as never);
			expect(transforms).toHaveLength(0);
		} finally {
			console.warn = original;
		}
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("must be absolute or start with ~");
	});

	test("enabled: false skips", async () => {
		const file = tempFile(JSON.stringify({ global: ["*"] }));
		const { ctx, transforms } = fakeCtx({ file, enabled: false });
		await plugin.setup(ctx as never);
		expect(transforms).toHaveLength(0);
	});
});
