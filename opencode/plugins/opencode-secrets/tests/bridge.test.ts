/**
 * Tests for the secrets bridge that `opencode-codemode`'s nested tool calls use.
 *
 * Isolation: `tests/run.sh` runs this file with a temp `HOME` and temp XDG dirs,
 * so the plugin's state dir (placeholder key, learned file) and its default
 * registry path stay inside that temp dir. The real `~/.config/opencode` and
 * `~/.local/share/opencode` are never read or written.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.env.OPENCODE_SECRETS_TEST_ROOT ?? "";
const home = process.env.HOME ?? "";
if (root === "" || home !== join(root, "home")) {
	throw new Error(
		"these tests need an isolated HOME: run them with `bash tests/run.sh` (or `bun run test`) in the plugin directory",
	);
}

const registryPath = join(home, "registry.json");
/** The registered dummy secret; never a real credential. */
const TOKEN = "DUMMY-TOKEN-7f3a9c1e5b2d";
const PLACEHOLDER_RE = /\$\$[A-Z0-9_]+\$\$/;

const stateDir = join(home, ".local/share/opencode");
mkdirSync(stateDir, { recursive: true });
mkdirSync(join(home, ".config/opencode"), { recursive: true });
writeFileSync(
	registryPath,
	JSON.stringify({
		entries: [{ friendlyName: "TESTTOKEN", type: "plain", content: TOKEN, mode: "obfuscate" }],
	}),
);

type Hook = (event: Record<string, unknown>) => void;
const hooks: Record<string, Hook[]> = {};
const ctx = {
	options: { enabled: true, registry: registryPath },
	session: {
		hook: async (name: string, hook: Hook) => {
			(hooks[`session.${name}`] ??= []).push(hook);
		},
	},
	tool: {
		hook: async (name: string, hook: Hook) => {
			(hooks[`tool.${name}`] ??= []).push(hook);
		},
	},
};

let plugin: { id: string; setup: (context: unknown) => Promise<void> };
let bridge: {
	restoreInput(tool: string, input: unknown): unknown;
	scrubValue(value: unknown): unknown;
};

beforeAll(async () => {
	plugin = (await import("../index.ts")).default;
	await plugin.setup(ctx);
	const published = (globalThis as Record<symbol, unknown>)[
		Symbol.for("opencode-secrets.bridge/v1")
	];
	expect(published).toBeDefined();
	bridge = published as typeof bridge;
});

afterAll(() => {
	// Nothing to clean: `tests/run.sh` owns the temp root, and removing it here would fight it.
	expect(statSync(home).isDirectory()).toBe(true);
	void rmSync;
});

describe("bridge publication", () => {
	test("is keyed by the symbol the codemode bridge looks up", async () => {
		const { getSecretsBridge, SECRETS_BRIDGE_SYMBOL } =
			await import("../../opencode-codemode/sandbox/secrets.ts");
		expect(SECRETS_BRIDGE_SYMBOL).toBe(Symbol.for("opencode-secrets.bridge/v1"));
		expect(getSecretsBridge()).toBe(bridge);
	});

	test("exposes exactly restoreInput and scrubValue", () => {
		expect(Object.keys(bridge).sort()).toEqual(["restoreInput", "scrubValue"]);
		expect(typeof bridge.restoreInput).toBe("function");
		expect(typeof bridge.scrubValue).toBe("function");
	});

	test("writes its state only under the fake HOME", () => {
		expect(readFileSync(join(stateDir, "opencode-secrets.key"), "utf8").trim()).toMatch(
			/^[0-9a-f]{64}$/,
		);
		expect(home.startsWith(tmpdir())).toBe(true);
		// The learned file is optional, but nothing may appear outside the temp root.
		expect(home).toBe(join(root, "home"));
	});
});

describe("restoreInput", () => {
	/** A placeholder for the registered value, taken from a scrub. */
	const placeholder = (): string => {
		const scrubbed = bridge.scrubValue({ text: `TOKEN=${TOKEN}` }) as { text: string };
		const match = PLACEHOLDER_RE.exec(scrubbed.text);
		expect(match).not.toBeNull();
		return match![0];
	};

	test("restores a placeholder in a write tool's input", () => {
		expect(bridge.restoreInput("write", { path: "a.txt", content: placeholder() })).toEqual({
			path: "a.txt",
			content: TOKEN,
		});
	});

	test("restores placeholders nested in arrays and objects", () => {
		const input = {
			command: "echo",
			env: { TOKEN: placeholder() },
			args: [placeholder(), "literal"],
		};
		expect(bridge.restoreInput("shell", input)).toEqual({
			command: "echo",
			env: { TOKEN },
			args: [TOKEN, "literal"],
		});
	});

	test("leaves a read-only tool's input alone, as the execute.before hook does", () => {
		const input = { path: `/tmp/${placeholder()}` };
		expect(bridge.restoreInput("read", input)).toEqual(input);
		expect(bridge.restoreInput("ffgrep", input)).toEqual(input);
	});

	test("matches the execute.before hook for the same input", () => {
		// Same closures: the hook mutates its event the way core calls it, and the bridge is called
		// with an identical event, so both results must match tool by tool.
		const hook = hooks["tool.execute.before"]?.[0];
		expect(hook).toBeDefined();
		for (const tool of ["write", "read"]) {
			const throughHook = { tool, input: { content: placeholder(), list: [placeholder()] } };
			hook!(throughHook);
			expect(bridge.restoreInput(tool, { content: placeholder(), list: [placeholder()] })).toEqual(
				throughHook.input,
			);
		}
	});
});

describe("scrubValue", () => {
	test("scrubs strings inside arrays as well as objects", () => {
		const scrubbed = bridge.scrubValue({ lines: [TOKEN, "plain"] }) as { lines: string[] };
		expect(scrubbed.lines[0]).not.toContain(TOKEN);
		expect(scrubbed.lines[0]).toMatch(PLACEHOLDER_RE);
		expect(scrubbed.lines[1]).toBe("plain");
	});

	test("replaces a whole registered value with its placeholder", () => {
		const scrubbed = bridge.scrubValue({ text: `TOKEN=${TOKEN}` }) as { text: string };
		expect(scrubbed.text).not.toContain(TOKEN);
		expect(scrubbed.text).toMatch(PLACEHOLDER_RE);
	});

	test("scrubs nested structures and leaves non-strings alone", () => {
		const scrubbed = bridge.scrubValue({
			content: [{ type: "text", text: `value ${TOKEN}` }],
			metadata: { count: 2, nested: { value: TOKEN } },
		}) as { content: { text: string }[]; metadata: { count: number; nested: { value: string } } };
		expect(scrubbed.content[0]!.text).not.toContain(TOKEN);
		expect(scrubbed.metadata.nested.value).not.toContain(TOKEN);
		expect(scrubbed.metadata.count).toBe(2);
	});

	test("returns undefined and null unchanged", () => {
		expect(bridge.scrubValue(undefined)).toBeUndefined();
		expect(bridge.scrubValue(null)).toBeNull();
	});

	test("matches the execute.after hook for the same value", () => {
		const hook = hooks["tool.execute.after"]?.[0];
		expect(hook).toBeDefined();
		const event: Record<string, unknown> = { tool: "read", result: { content: `secret ${TOKEN}` } };
		hook!(event);
		expect(bridge.scrubValue({ content: `secret ${TOKEN}` })).toEqual(event.result);
	});

	test("scrubs a result whose strings sit directly in an array", () => {
		// `{ lines: ["…"] }` is the shape a line-oriented tool returns; before the array walk these
		// strings reached the model unscrubbed.
		const hook = hooks["tool.execute.after"]?.[0];
		expect(hook).toBeDefined();
		const event: Record<string, unknown> = { tool: "read", result: { lines: [TOKEN, "plain"] } };
		hook!(event);
		const lines = (event.result as { lines: string[] }).lines;
		expect(lines[0]).not.toContain(TOKEN);
		expect(lines[0]).toMatch(PLACEHOLDER_RE);
		expect(lines[1]).toBe("plain");
	});

	test("does not scrub a derived prefix, which is why the sandbox scrubs nested results", () => {
		// Documents the real limit: the scrubber matches registered values, not slices of them. A
		// script only stays safe because the bridge never hands it the real value in the first place.
		const scrubbed = bridge.scrubValue({ text: `prefix=${TOKEN.slice(0, 9)}` }) as { text: string };
		expect(scrubbed.text).toContain(TOKEN.slice(0, 9));
	});
});

describe("disabled plugin", () => {
	test("withdraws a bridge published by an earlier setup, so nested tool calls fail closed", async () => {
		const key = Symbol.for("opencode-secrets.bridge/v1");
		// The default setup in `beforeAll` already published the bridge; a hot reload into a disabled
		// plugin must remove it rather than leave the previous one behind.
		expect((globalThis as Record<symbol, unknown>)[key]).toBeDefined();
		const others = { ...hooks };
		for (const name of Object.keys(others)) delete hooks[name];
		await plugin.setup({
			options: { enabled: false },
			session: ctx.session,
			tool: ctx.tool,
		});
		expect((globalThis as Record<symbol, unknown>)[key]).toBeUndefined();
		// Restore the enabled bridge for any later test in this file.
		await plugin.setup(ctx);
		expect((globalThis as Record<symbol, unknown>)[key]).toBeDefined();
	});
});
