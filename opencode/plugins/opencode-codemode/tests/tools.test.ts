import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
	ALWAYS_EXCLUDED,
	capDetails,
	createToolBridge,
	decodeInput,
	renderResult,
	selectTools,
	truncate,
	whollyDenied,
	type CallingToolContext,
	type NestedTool,
	type PermissionRule,
} from "../sandbox/tools.ts";
import type { SecretsBridge } from "../sandbox/secrets.ts";

const call: CallingToolContext = {
	sessionID: "ses_1",
	agent: "build",
	messageID: "msg_1",
	id: "call_parent",
	signal: new AbortController().signal,
};

const tool = (overrides: Partial<NestedTool> & Pick<NestedTool, "id" | "name">): NestedTool => ({
	description: "",
	input: {},
	execute: async () => ({ content: "ok" }),
	...overrides,
});

/** Records the order in which the bridge touches secrets, and maps `@`-values. */
function recordingSecrets(): { secrets: SecretsBridge; order: string[] } {
	const order: string[] = [];
	return {
		order,
		secrets: {
			restoreInput(name, input) {
				order.push(`restore:${name}`);
				return JSON.parse(JSON.stringify(input).replaceAll("@token@", "real-token-value"));
			},
			scrubValue(value) {
				order.push("scrub");
				return JSON.parse(JSON.stringify(value).replaceAll("real-token-value", "@token@"));
			},
		},
	};
}

describe("selectTools", () => {
	test("always drops the sandbox, workflow and subagent tools", () => {
		const names = selectTools([
			tool({ id: "execute", name: "execute" }),
			tool({ id: "code", name: "code" }),
			tool({ id: "workflow", name: "workflow" }),
			tool({ id: "subagent", name: "subagent" }),
			tool({ id: "read", name: "read" }),
		]).map((entry) => entry.name);
		expect(names).toEqual(["read"]);
		expect(ALWAYS_EXCLUDED).toEqual(["execute", "code", "workflow", "subagent"]);
	});

	test("drops the calling tool itself and any extra exclusion", () => {
		const names = selectTools(
			[tool({ id: "codemode_probe", name: "codemode_probe" }), tool({ id: "read", name: "read" })],
			{ exclude: ["codemode_probe"] },
		).map((entry) => entry.name);
		expect(names).toEqual(["read"]);
	});

	test("drops tools the agent's rules wholly deny, keeps partial denies and asks", () => {
		const permissions: PermissionRule[] = [
			{ action: "*", resource: "*", effect: "allow" },
			{ action: "grep", resource: "*", effect: "deny" },
			{ action: "write", resource: "src/*", effect: "deny" },
			{ action: "shell", resource: "*", effect: "ask" },
		];
		const names = selectTools(
			[
				tool({ id: "read", name: "read" }),
				tool({ id: "grep", name: "grep" }),
				tool({ id: "write", name: "write" }),
				tool({ id: "shell", name: "shell" }),
			],
			{ agentPermissions: permissions },
		).map((entry) => entry.name);
		expect(names).toEqual(["read", "write", "shell"]);
	});

	test("the last matching universal rule wins, as in the config", () => {
		const denyThenAllow: PermissionRule[] = [
			{ action: "grep", resource: "*", effect: "deny" },
			{ action: "grep", resource: "*", effect: "allow" },
		];
		expect(whollyDenied(tool({ id: "grep", name: "grep" }), denyThenAllow)).toBe(false);
		const allowThenDeny: PermissionRule[] = [
			{ action: "*", resource: "*", effect: "allow" },
			{ action: "grep", resource: "*", effect: "deny" },
		];
		expect(whollyDenied(tool({ id: "grep", name: "grep" }), allowThenDeny)).toBe(true);
	});

	test("an explicit allowlist intersects with the agent's rules", () => {
		const names = selectTools(
			[tool({ id: "read", name: "read" }), tool({ id: "shell", name: "shell" })],
			{
				allowedTools: ["shell"],
				agentPermissions: [{ action: "shell", resource: "*", effect: "deny" }],
			},
		).map((entry) => entry.name);
		expect(names).toEqual([]);
	});
});

describe("createToolBridge", () => {
	test("restores the input, dispatches with codemode and the parent identity, then scrubs", async () => {
		const { secrets, order } = recordingSecrets();
		const seen: { input: unknown; context: Record<string, unknown> }[] = [];
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "read",
					name: "read",
					execute: async (input, context) => {
						seen.push({ input, context: { ...context } });
						return { content: "file has real-token-value", metadata: { lines: 1 } };
					},
				}),
			],
			call,
			options: { secrets },
		});
		expect(bridge.names).toEqual(["read"]);
		const result = await bridge.call("read", { path: "@token@" });
		expect(seen).toEqual([
			{
				input: { path: "real-token-value" },
				context: {
					sessionID: "ses_1",
					agent: "build",
					messageID: "msg_1",
					id: "call_parent",
					signal: expect.any(AbortSignal),
					progress: expect.any(Function),
					codemode: true,
				},
			},
		]);
		expect(order).toEqual(["restore:read", "scrub"]);
		expect(result).toEqual({
			text: "file has @token@",
			details: { metadata: { lines: 1 } },
			isError: false,
		});
	});

	test("scrubs the error text of a failed nested call", async () => {
		const { secrets, order } = recordingSecrets();
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "shell",
					name: "shell",
					execute: async () => {
						throw new Error("Permission denied: shell echo real-token-value");
					},
				}),
			],
			call,
			options: { secrets },
		});
		expect(await bridge.call("shell", { command: "x" })).toEqual({
			text: "Permission denied: shell echo @token@",
			isError: true,
		});
		expect(order).toEqual(["restore:shell", "scrub"]);
	});

	test("reports a permission denial the tool hid behind its own error message", async () => {
		// Core's Tool.Error wrapper: `{ message, error }`, with the denial in `error`.
		const denial = {
			_tag: "Permission.BlockedError",
			permission: "shell",
			resources: ["*"],
			rules: [],
		};
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "shell",
					name: "shell",
					execute: async () => {
						throw Object.assign(new Error("Unable to execute command: cat ~/.ssh/id_ed25519"), {
							error: denial,
						});
					},
				}),
			],
			call,
			options: { requireSecretsBridge: false },
		});
		expect(await bridge.call("shell", { command: "cat ~/.ssh/id_ed25519" })).toEqual({
			text: "Permission denied: shell",
			isError: true,
		});
	});

	test("reports a nested permission denial, and the denial's own reason when it has one", async () => {
		const denial = {
			_tag: "Permission.BlockedError",
			permission: "read",
			reason: "Denied by the workspace policy",
		};
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "read",
					name: "read",
					execute: async () => {
						throw { message: "File not found: secret", error: { message: "inner", error: denial } };
					},
				}),
			],
			call,
			options: { requireSecretsBridge: false },
		});
		expect(await bridge.call("read", { path: "secret" })).toEqual({
			text: "Denied by the workspace policy",
			isError: true,
		});
	});

	test("keeps a failure's own message when it is not a permission denial", async () => {
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "shell",
					name: "shell",
					execute: async () => {
						throw Object.assign(new Error("Unable to execute command: exit 1"), {
							error: { _tag: "Shell.ExitError", code: 1 },
						});
					},
				}),
			],
			call,
			options: { requireSecretsBridge: false },
		});
		expect(await bridge.call("shell", { command: "exit 1" })).toEqual({
			text: "Unable to execute command: exit 1",
			isError: true,
		});
	});

	test("fails closed when the secrets bridge is missing", async () => {
		let ran = false;
		const bridge = createToolBridge({
			tools: [
				tool({ id: "read", name: "read", execute: async () => ((ran = true), { content: "x" }) }),
			],
			call,
		});
		expect(bridge.names).toEqual([]);
		expect(bridge.blockedReason).toContain("opencode-secrets is not loaded");
		const result = await bridge.call("read", {});
		expect(ran).toBe(false);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("opencode-secrets is not loaded");
	});

	test("runs without the bridge only when explicitly allowed to", async () => {
		const bridge = createToolBridge({
			tools: [tool({ id: "read", name: "read" })],
			call,
			options: { requireSecretsBridge: false },
		});
		expect(bridge.names).toEqual(["read"]);
		expect(await bridge.call("read", {})).toEqual({ text: "ok", isError: false });
	});

	test("refuses to run a tool when the arguments cannot be restored", async () => {
		let ran = false;
		const bridge = createToolBridge({
			tools: [
				tool({ id: "read", name: "read", execute: async () => ((ran = true), { content: "x" }) }),
			],
			call,
			options: {
				secrets: {
					restoreInput: () => {
						throw new Error("registry unreadable");
					},
					scrubValue: (value) => value,
				},
			},
		});
		const result = await bridge.call("read", { path: "@token@" });
		expect(ran).toBe(false);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("could not restore");
	});

	test("never returns unscrubbed text when scrubbing fails", async () => {
		const bridge = createToolBridge({
			tools: [
				tool({ id: "read", name: "read", execute: async () => ({ content: "real-token-value" }) }),
			],
			call,
			options: {
				secrets: {
					restoreInput: (_tool, input) => input,
					scrubValue: () => {
						throw new Error("store broken");
					},
				},
			},
		});
		const result = await bridge.call("read", {});
		expect(result.isError).toBe(true);
		expect(result.text).not.toContain("real-token-value");
		expect(result.text).toContain("could not scrub");
	});

	test("an unknown tool is refused with the available names", async () => {
		const { secrets } = recordingSecrets();
		const bridge = createToolBridge({
			tools: [tool({ id: "read", name: "read" }), tool({ id: "grep", name: "grep" })],
			call,
			options: { secrets },
		});
		expect(await bridge.call("shell", {})).toEqual({
			text: 'Unknown tool "shell". Available: grep, read',
			isError: true,
		});
	});

	test("a filtered-out tool says why instead of looking like a typo", async () => {
		const { secrets } = recordingSecrets();
		const bridge = createToolBridge({
			tools: [
				tool({ id: "read", name: "read" }),
				tool({ id: "grep", name: "grep" }),
				tool({ id: "shell", name: "shell" }),
			],
			call,
			agentPermissions: [{ action: "grep", resource: "*", effect: "deny" }],
			options: { secrets },
		});
		expect(await bridge.call("grep", {})).toEqual({
			text: 'Tool "grep" is not available to this agent: its permission rules deny it, or scripts may not call it',
			isError: true,
		});
	});

	test("the nested-call budget is enforced", async () => {
		const { secrets } = recordingSecrets();
		const bridge = createToolBridge({
			tools: [tool({ id: "read", name: "read" })],
			call,
			options: { secrets, maxCalls: 2 },
		});
		expect((await bridge.call("read", {})).isError).toBe(false);
		expect((await bridge.call("read", {})).isError).toBe(false);
		expect(await bridge.call("read", {})).toEqual({
			text: "Nested tool-call budget (2) exhausted",
			isError: true,
		});
	});

	test("an Effect-schema input is decoded and a bad call never reaches the handler", async () => {
		const { secrets } = recordingSecrets();
		let ran = false;
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "read",
					name: "read",
					input: Schema.Struct({ path: Schema.String, limit: Schema.optional(Schema.Number) }),
					execute: async () => {
						ran = true;
						return { content: "x" };
					},
				}),
			],
			call,
			options: { secrets },
		});
		const result = await bridge.call("read", { limit: 10 });
		expect(ran).toBe(false);
		expect(result.isError).toBe(true);
		expect(result.text).toContain('Invalid arguments for tool "read"');
	});

	test("a raw JSON-Schema input passes through undecoded", () => {
		expect(
			decodeInput(
				tool({ id: "ffgrep", name: "ffgrep", input: { type: "object", properties: {} } }),
				{ pattern: "x", extra: 1 },
			),
		).toEqual({ ok: true, value: { pattern: "x", extra: 1 } });
	});

	test("the decode error is scrubbed, because it is built from the restored input", async () => {
		// A schema whose message echoed the received value (possible for a plugin tool's own refinement)
		// would hand the script a real secret; every bridge-generated failure goes through scrubValue.
		const scrubbed: unknown[] = [];
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "read",
					name: "read",
					input: Schema.Struct({ path: Schema.String }),
				}),
			],
			call,
			options: {
				secrets: {
					restoreInput: (_tool, input) =>
						JSON.parse(JSON.stringify(input).replaceAll("@token@", "real-token-value")),
					scrubValue: (value) => {
						scrubbed.push(value);
						return String(value).replaceAll("real-token-value", "@token@");
					},
				},
			},
		});
		const result = await bridge.call("read", { limit: 10 });
		expect(result.isError).toBe(true);
		expect(result.text).toContain('Invalid arguments for tool "read"');
		expect(scrubbed).toHaveLength(1);
		expect(scrubbed[0]).toBe(result.text);
	});

	test("a failure to scrub a bridge message hides it instead of leaking it", async () => {
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "read",
					name: "read",
					input: Schema.Struct({ path: Schema.String }),
				}),
			],
			call,
			options: {
				secrets: {
					restoreInput: (_tool, input) => input,
					scrubValue: () => {
						throw new Error("store broken");
					},
				},
			},
		});
		const result = await bridge.call("read", { limit: 10 });
		expect(result.isError).toBe(true);
		expect(result.text).toContain("message withheld");
	});

	test("refuses a result the secrets bridge did not scrub into text", async () => {
		const bridge = createToolBridge({
			tools: [
				tool({ id: "read", name: "read", execute: async () => ({ content: "real-token-value" }) }),
			],
			call,
			options: {
				secrets: {
					restoreInput: (_tool, input) => input,
					// A malformed bridge: no `text` field, so the unscrubbed `rendered.text` must not be used.
					scrubValue: () => ({ details: { metadata: { ok: true } } }),
				},
			},
		});
		const result = await bridge.call("read", {});
		expect(result.isError).toBe(true);
		expect(result.text).toContain("did not scrub into text");
		expect(result.text).not.toContain("real-token-value");
	});

	test("lists callable tools with their descriptions and schemas", () => {
		const { secrets } = recordingSecrets();
		const bridge = createToolBridge({
			tools: [
				tool({ id: "read", name: "read", description: "Read a file", input: { type: "object" } }),
				tool({ id: "grep", name: "grep", description: "Search" }),
			],
			call,
			options: { secrets },
		});
		expect(bridge.list).toEqual([
			{ id: "grep", name: "grep", description: "Search", input: {} },
			{ id: "read", name: "read", description: "Read a file", input: { type: "object" } },
		]);
	});

	test("truncates a huge nested result head+tail", async () => {
		const { secrets } = recordingSecrets();
		const bridge = createToolBridge({
			tools: [
				tool({ id: "read", name: "read", execute: async () => ({ content: "x".repeat(200_000) }) }),
			],
			call,
			options: { secrets },
		});
		const result = await bridge.call("read", {});
		expect(result.text.length).toBeLessThan(60_000);
		expect(result.text).toContain("chars of nested output omitted");
	});

	test("caps a huge structured output the same way as the text", async () => {
		const { secrets } = recordingSecrets();
		const bridge = createToolBridge({
			tools: [
				tool({
					id: "read",
					name: "read",
					execute: async () => ({
						content: "small text",
						output: { lines: "x".repeat(200_000) },
						metadata: { lines: 1 },
					}),
				}),
			],
			call,
			options: { secrets },
		});
		const result = await bridge.call("read", {});
		expect(result.text).toBe("small text");
		expect(result.details?.metadata).toEqual({ lines: 1 });
		expect(typeof result.details?.output).toBe("string");
		expect(result.details?.output).toContain("structured output omitted");
		// The script can still reach the full text through the text half.
		expect(JSON.stringify(result.details).length).toBeLessThan(60_000);
	});
});

describe("capDetails", () => {
	test("keeps small details untouched", () => {
		expect(capDetails({ output: { a: 1 }, metadata: { m: 2 } })).toEqual({
			output: { a: 1 },
			metadata: { m: 2 },
		});
		expect(capDetails(undefined)).toBeUndefined();
	});

	test("replaces oversized metadata with a note and keeps a small output", () => {
		const capped = capDetails({ output: { a: 1 }, metadata: { blob: "x".repeat(60_000) } });
		expect(capped?.output).toEqual({ a: 1 });
		const note = capped?.metadata as { truncated?: string } | undefined;
		expect(String(note?.truncated)).toContain("structured metadata omitted");
	});

	test("drops unserializable details instead of throwing", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const capped = capDetails({ output: circular });
		expect(typeof capped?.output).toBe("string");
		expect(String(capped?.output)).toContain("unserializable data");
	});
});

describe("renderResult", () => {
	test("keeps text content and the structured details", () => {
		expect(renderResult({ content: "body", output: { a: 1 }, metadata: { m: 2 } })).toEqual({
			text: "body",
			details: { output: { a: 1 }, metadata: { m: 2 } },
		});
	});

	test("joins text items and notes dropped file items", () => {
		expect(
			renderResult({
				content: [
					{ type: "text", text: "line one" },
					{ type: "file", uri: "data:image/png;base64,AAA", mime: "image/png" },
					{ type: "text", text: "line two" },
				],
			}).text,
		).toBe("line one\nline two\n[1 attached file omitted: nested calls skip image normalization]");
	});

	test("falls back to the structured output when there is no content", () => {
		expect(renderResult({ output: { ok: true } }).text).toBe('{\n  "ok": true\n}');
	});

	test("truncate leaves small text alone", () => {
		expect(truncate("short")).toEqual({ text: "short", truncated: false });
	});
});
