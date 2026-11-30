/**
 * The OpenCode wiring: which sessions get the entry, one put per session, the
 * compaction strip and the file watcher. Uses a fake plugin context; no OpenCode,
 * no model.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.ts";
import { ENTRY_KEY } from "../lib.ts";

const TEXT = "# Orchestrator\n\nBe direct.";

// Captured for the whole file: warnings also come from hooks, which run after
// setup returns.
const warnings: string[] = [];
let originalWarn: typeof console.warn;
beforeAll(() => {
	originalWarn = console.warn;
	console.warn = (message: string) => warnings.push(message);
});
afterAll(() => {
	console.warn = originalWarn;
});
beforeEach(() => {
	warnings.length = 0;
});

interface SessionShape {
	parentID?: string;
	agent?: string;
}

interface FakeOptions {
	text?: string;
	sessions?: Record<string, SessionShape>;
	agents?: Record<string, { mode?: string; hidden?: boolean }>;
	file?: string;
}

function tempFile(content: string): string {
	const dir = mkdtempSync(join(tmpdir(), "opencode-orchestrator-instructions-"));
	const file = join(dir, "orchestrator.md");
	writeFileSync(file, content);
	return file;
}

async function load(options: FakeOptions = {}) {
	const puts: { sessionID: string; key: string; value: string }[] = [];
	const hooks = new Map<string, Function[]>();
	const sessions = options.sessions ?? {
		root: {},
		child: { parentID: "root", agent: "stepper" },
		build: { agent: "build" },
		explorer: { agent: "explorer" },
		ghost: { agent: "ghost" },
	};
	const agents = options.agents ?? {
		build: { mode: "primary", hidden: false },
		stepper: { mode: "subagent" },
		explorer: { mode: "subagent" },
		ghost: { mode: "primary", hidden: true },
	};
	const ctx = {
		options: { file: options.file ?? tempFile(options.text ?? TEXT) },
		location: { directory: "/tmp/project" },
		session: {
			hook: async (name: string, fn: Function) => hooks.set(name, [...(hooks.get(name) ?? []), fn]),
			get: async ({ sessionID }: { sessionID: string }) => {
				const session = sessions[sessionID];
				if (!session) throw new Error(`session not found: ${sessionID}`);
				return { id: sessionID, ...session };
			},
			instructions: {
				entry: {
					put: async (input: { sessionID: string; key: string; value: string }) => {
						puts.push(input);
					},
					list: async () => [],
				},
			},
		},
		agent: {
			get: async ({ agentID }: { agentID: string }) => {
				const agent = agents[agentID];
				if (!agent) throw new Error(`agent not found: ${agentID}`);
				return { location: {}, data: { id: agentID, ...agent } };
			},
		},
	};
	const cleanup = await plugin.setup(ctx as any);
	const prompt = async (sessionID: string, promptText = "hello") => {
		for (const hook of hooks.get("prompt") ?? [])
			await hook({
				sessionID,
				messageID: "msg_1",
				prompt: { text: promptText },
				delivery: "steer",
			});
	};
	const compaction = async (system: { text: string; metadata?: any }[]) => {
		for (const hook of hooks.get("compaction") ?? []) await hook({ sessionID: "root", system });
	};
	return { puts, hooks, prompt, compaction, cleanup };
}

describe("prompt hook", () => {
	test("a root session without an agent gets one entry with the file text", async () => {
		const { puts, prompt } = await load();
		await prompt("root");
		expect(puts).toEqual([{ sessionID: "root", key: ENTRY_KEY, value: TEXT }]);
	});

	test("a second turn of the same session does not put again", async () => {
		const { puts, prompt } = await load();
		await prompt("root");
		await prompt("root", "second turn");
		await prompt("root", "third turn");
		expect(puts).toHaveLength(1);
	});

	test("a child session (parentID) gets nothing", async () => {
		const { puts, prompt } = await load();
		await prompt("child");
		expect(puts).toHaveLength(0);
	});

	test("a primary visible agent qualifies, a subagent and a hidden primary do not", async () => {
		const { puts, prompt } = await load();
		await prompt("build");
		await prompt("explorer");
		await prompt("ghost");
		expect(puts.map((put) => put.sessionID)).toEqual(["build"]);
	});

	test("an unknown agent contributes nothing", async () => {
		const { puts, prompt } = await load({ sessions: { mystery: { agent: "nobody" } } });
		await prompt("mystery");
		expect(puts).toHaveLength(0);
		expect(warnings).toHaveLength(0);
	});

	test("a session that no longer exists only warns once", async () => {
		const { puts, prompt } = await load({ sessions: {} });
		await prompt("gone");
		await prompt("gone");
		expect(puts).toHaveLength(0);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("could not add the orchestrator text");
	});
});

describe("agent switches inside one session", () => {
	// The TUI's Tab switches between user-facing primary agents (build, plan) without
	// leaving the session, so the same session is prompted again under another role.
	const AGENTS = { build: { mode: "primary" }, plan: { mode: "primary" } };

	test("build -> plan -> build keeps the one entry written on the first turn", async () => {
		const sessions: Record<string, SessionShape> = { root: { agent: "build" } };
		const { puts, prompt } = await load({ sessions, agents: AGENTS });
		await prompt("root", "build turn");
		sessions.root = { agent: "plan" };
		await prompt("root", "plan turn");
		sessions.root = { agent: "build" };
		await prompt("root", "build turn again");
		expect(puts).toEqual([{ sessionID: "root", key: ENTRY_KEY, value: TEXT }]);
	});

	test("a session that starts on plan then switches to build keeps one entry", async () => {
		const sessions: Record<string, SessionShape> = { root: { agent: "plan" } };
		const { puts, prompt } = await load({ sessions, agents: AGENTS });
		await prompt("root", "plan turn");
		sessions.root = { agent: "build" };
		await prompt("root", "build turn");
		expect(puts).toEqual([{ sessionID: "root", key: ENTRY_KEY, value: TEXT }]);
	});
});

describe("file problems", () => {
	test("a missing file warns once and contributes nothing, then a new file is picked up", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ooi-"));
		const file = join(dir, "orchestrator.md");
		const { puts, prompt } = await load({ file, sessions: { root: {} } });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("was not found");
		await prompt("root");
		expect(puts).toHaveLength(0);

		writeFileSync(file, TEXT);
		await prompt("root", "again");
		expect(puts).toEqual([{ sessionID: "root", key: ENTRY_KEY, value: TEXT }]);
	});

	test("a blank file warns once and contributes nothing", async () => {
		const { puts, prompt } = await load({ text: "   \n\n" });
		await prompt("root");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("is empty");
		expect(puts).toHaveLength(0);
	});

	test("a relative options.file warns once and registers nothing", async () => {
		const { hooks } = await load({ file: "agents/orchestrator.md" });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("must be absolute");
		expect(hooks.size).toBe(0);
	});

	test("a file edited after a session was seeded changes only later sessions", async () => {
		const file = tempFile(TEXT);
		const { puts, prompt } = await load({ file, sessions: { first: {}, second: {} } });
		await prompt("first");
		writeFileSync(file, "# Orchestrator\n\nNew rule.");
		await prompt("first", "old session keeps its bytes");
		await prompt("second");
		expect(puts).toEqual([
			{ sessionID: "first", key: ENTRY_KEY, value: TEXT },
			{ sessionID: "second", key: ENTRY_KEY, value: "# Orchestrator\n\nNew rule." },
		]);
	});
});

describe("compaction hook", () => {
	test("our entry is stripped from the compaction system text", async () => {
		const { compaction } = await load();
		const system = [
			{ text: "BASE" },
			{
				text: `AGENTS\n\n<context key="${ENTRY_KEY}">\n${TEXT}\n</context>`,
				metadata: {
					experimental: {
						instructions: [
							{ key: "api/agents", text: "AGENTS" },
							{
								key: `api/${ENTRY_KEY}`,
								text: `<context key="${ENTRY_KEY}">\n${TEXT}\n</context>`,
							},
						],
					},
				},
			},
		];
		await compaction(system);
		expect(system[0].text).toBe("BASE");
		expect(system[1].text).toBe("AGENTS");
		expect(system[1].text).not.toContain("Orchestrator");
	});
});
