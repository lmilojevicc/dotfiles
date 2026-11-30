import { describe, expect, test } from "bun:test";
import { createSandbox, MAX_CONCURRENT } from "../sandbox/index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("sandbox", () => {
	test("returns the script's value after a JSON round trip", async () => {
		const sandbox = createSandbox();
		const result = await sandbox.run("return { doubled: [1, 2, 3].map((n) => n * 2) }");
		expect(result.ok).toBe(true);
		expect(result.value).toEqual({ doubled: [2, 4, 6] });
		expect(result.calls).toEqual([]);
	});

	test("returns undefined for a script without a return value", async () => {
		const result = await createSandbox().run("console.log('only logs')");
		expect(result.ok).toBe(true);
		expect(result.value).toBeUndefined();
		expect(result.logs).toEqual(["only logs"]);
	});

	test("awaits a host function and hands back its value", async () => {
		const seen: unknown[] = [];
		const sandbox = createSandbox({
			functions: {
				read: async (args) => {
					seen.push(args);
					return { text: "127.0.0.1 localhost\n" };
				},
			},
		});
		const result = await sandbox.run(
			'const out = await tools.read({ path: "/etc/hosts" }); return out.text.length',
		);
		expect(seen).toEqual([{ path: "/etc/hosts" }]);
		expect(result.ok).toBe(true);
		expect(result.value).toBe(20);
		expect(result.calls).toEqual([{ name: "read", status: "ok", durationMs: expect.any(Number) }]);
	});

	test("runs independent calls concurrently through the bridge", async () => {
		let inFlight = 0;
		let peak = 0;
		const sandbox = createSandbox({
			functions: {
				work: async (args) => {
					inFlight++;
					peak = Math.max(peak, inFlight);
					await sleep(20);
					inFlight--;
					return args;
				},
			},
		});
		const result = await sandbox.run(
			"const [a, b] = await Promise.all([tools.work(1), tools.work(2)]); return a + b",
		);
		expect(result.value).toBe(3);
		expect(peak).toBe(2);
	});

	test("rejects a host call that failed, with its message", async () => {
		const sandbox = createSandbox({
			functions: {
				shell: async () => {
					throw new Error("Permission denied: shell");
				},
			},
		});
		const result = await sandbox.run(
			'try {\n  await tools.shell({ command: "x" });\n} catch (error) {\n  throw new Error("wrapped: " + error.message);\n}',
		);
		expect(result.ok).toBe(false);
		expect(result.error?.message).toBe("wrapped: Permission denied: shell");
		expect(result.calls).toEqual([
			{ name: "shell", status: "error", durationMs: expect.any(Number) },
		]);
	});

	test("an unknown host function rejects without reaching the host", async () => {
		let called = false;
		const sandbox = createSandbox({
			functions: {
				read: async () => {
					called = true;
				},
			},
		});
		const result = await sandbox.run("await tools.nope({})");
		expect(called).toBe(false);
		expect(result.ok).toBe(false);
		expect(result.error?.message).toContain('Unknown host function "nope"');
		expect(result.error?.message).toContain("Available: read");
	});

	test("an uncaught error carries a stack with the script's own line numbers", async () => {
		const result = await createSandbox().run(
			'function boom() {\n  throw new Error("kaboom");\n}\nboom();',
		);
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("script");
		expect(result.error?.name).toBe("Error");
		expect(result.error?.message).toBe("kaboom");
		expect(result.error?.stack).toContain("script.js:2:");
	});

	test("a syntax error is a script error with a location, not a sandbox failure", async () => {
		// QuickJS throws from `evalCode` before the script runs; the location is in its stack.
		const result = await createSandbox().run("return (");
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("script");
		expect(result.error?.name).toBe("SyntaxError");
		expect(result.error?.message).toContain("unexpected token");
		expect(result.error?.stack).toMatch(/script\.js:\d+:\d+/);
	});

	test("an infinite loop hits the deadline", async () => {
		const result = await createSandbox({ timeoutMs: 250 }).run("while (true) {}");
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("deadline");
		expect(result.error?.message).toBe("Script exceeded its 250 ms deadline");
		expect(result.timings.wallMs).toBeGreaterThanOrEqual(200);
		expect(result.timings.wallMs).toBeLessThan(5_000);
	});

	test("the deadline pauses while a host call is outstanding", async () => {
		const sandbox = createSandbox({
			timeoutMs: 200,
			functions: { slow: async () => sleep(400) },
		});
		const result = await sandbox.run(
			"const started = Date.now(); await tools.slow({}); return 'done'",
		);
		expect(result.ok).toBe(true);
		expect(result.value).toBe("done");
		expect(result.timings.wallMs).toBeGreaterThanOrEqual(400);
	});

	test("compute after a paused host call still counts against the deadline", async () => {
		const sandbox = createSandbox({
			timeoutMs: 300,
			functions: { slow: async () => sleep(400) },
		});
		const result = await sandbox.run("await tools.slow({}); while (true) {}");
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("deadline");
		expect(result.timings.wallMs).toBeGreaterThanOrEqual(650);
	});

	test("compute after one of several outstanding calls settles counts against the deadline", async () => {
		// `a` is still in flight when `b` settles. The script keeps computing after `await b`, so the
		// budget must resume instead of staying paused until every call returns.
		const sandbox = createSandbox({
			timeoutMs: 300,
			hardTimeoutMs: 1_000,
			functions: { slow: async () => sleep(1_200), fast: async () => undefined },
		});
		const result = await sandbox.run(
			"const a = tools.slow({}); const b = tools.fast({}); await b; while (true) {}",
		);
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("deadline");
		expect(result.error?.message).toBe("Script exceeded its 300 ms deadline");
		expect(result.timings.wallMs).toBeLessThan(1_000);
	});

	test("the hard cap covers host waits and kills the worker", async () => {
		const sandbox = createSandbox({
			timeoutMs: 10_000,
			hardTimeoutMs: 300,
			functions: { slow: async () => sleep(30_000) },
		});
		const started = performance.now();
		const result = await sandbox.run("await tools.slow({})");
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("deadline");
		expect(result.error?.message).toContain("hard cap");
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	test("the memory cap is enforced", async () => {
		const result = await createSandbox({ memoryLimitBytes: 8 * 1024 * 1024, timeoutMs: 5_000 }).run(
			"const held = []; while (true) held.push(new Array(100000).fill(7));",
		);
		expect(result.ok).toBe(false);
		expect(result.error?.message).toBe("out of memory");
	});

	test("an abort kills a spinning worker and reports the cancellation", async () => {
		const controller = new AbortController();
		const sandbox = createSandbox({ timeoutMs: 30_000 });
		const started = performance.now();
		setTimeout(() => controller.abort(), 100);
		const result = await sandbox.run("while (true) {}", { signal: controller.signal });
		const elapsed = performance.now() - started;
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("aborted");
		expect(elapsed).toBeLessThan(1_000);
	});

	test("a signal aborted before the run starts never spawns a worker", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await createSandbox({ timeoutMs: 30_000 }).run("while (true) {}", {
			signal: controller.signal,
		});
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("aborted");
		expect(result.timings.wallMs).toBe(0);
	});

	test("console output is captured, capped and never written to the host", async () => {
		const result = await createSandbox({ maxOutputBytes: 32 }).run(
			'console.log("one", { two: 2 }); console.warn("three"); console.log("x".repeat(64)); return 1',
		);
		expect(result.logs).toEqual(['one {"two":2}', "three"]);
		expect(result.logsDropped).toBe(1);
		expect(result.value).toBe(1);
	});

	test("an oversized return value fails with the cap in the message", async () => {
		const result = await createSandbox({ maxOutputBytes: 64 }).run("return 'x'.repeat(200)");
		expect(result.ok).toBe(false);
		expect(result.error?.name).toBe("RangeError");
		expect(result.error?.message).toContain("64-byte output cap");
	});

	test("a script that awaits something that can never settle fails instead of hanging", async () => {
		const result = await createSandbox({ timeoutMs: 5_000 }).run("await new Promise(() => {});");
		expect(result.ok).toBe(false);
		expect(result.error?.message).toContain("can never settle");
	});

	test("an unawaited call reports as discarded and cannot change the result afterwards", async () => {
		const sandbox = createSandbox({
			timeoutMs: 5_000,
			functions: { write: async () => sleep(60) },
		});
		const result = await sandbox.run('tools.write({ path: "a.txt" }); return "done"');
		expect(result.ok).toBe(true);
		expect(result.value).toBe("done");
		expect(result.calls).toEqual([
			{ name: "write", status: "discarded", durationMs: expect.any(Number) },
		]);
		// The host call was not cancelled by the snapshot; the returned metadata just no longer moves.
		await sleep(100);
		expect(result.calls[0]?.status).toBe("discarded");
	});

	test("a stopped run reports the calls it cancelled", async () => {
		const controller = new AbortController();
		const sandbox = createSandbox({
			timeoutMs: 30_000,
			functions: { slow: async () => sleep(30_000) },
		});
		setTimeout(() => controller.abort(), 100);
		const result = await sandbox.run("await tools.slow({})", { signal: controller.signal });
		expect(result.ok).toBe(false);
		expect(result.calls).toEqual([
			{ name: "slow", status: "cancelled", durationMs: expect.any(Number) },
		]);
	});

	test("a call whose arguments cannot be encoded fails instead of hanging the run", async () => {
		let called = false;
		const sandbox = createSandbox({
			timeoutMs: 5_000,
			hardTimeoutMs: 5_000,
			functions: {
				read: async () => {
					called = true;
				},
			},
		});
		const started = performance.now();
		const result = await sandbox.run(
			'const input = {}; input.self = input; try { await tools.read(input); } catch (error) { throw new Error("rejected: " + error.message); }',
		);
		expect(result.ok).toBe(false);
		expect(result.error?.message).toContain("rejected: ");
		expect(called).toBe(false);
		expect(performance.now() - started).toBeLessThan(2_000);
	});

	test("the guest has no Node, filesystem, network or timers", async () => {
		const result = await createSandbox().run(
			"return { require: typeof require, process: typeof process, fetch: typeof fetch, setTimeout: typeof setTimeout, fs: typeof globalThis.fs }",
		);
		expect(result.value).toEqual({
			require: "undefined",
			process: "undefined",
			fetch: "undefined",
			setTimeout: "undefined",
			fs: "undefined",
		});
	});

	test("configured globals are top-level identifiers", async () => {
		const added: string[] = [];
		const result = await createSandbox({
			functions: {
				agent: async (args) => ({ text: `ran ${(args as { name: string }).name}` }),
				log: (args) => {
					added.push(String(args));
					return undefined;
				},
			},
			globals: ["agent", "log"],
		}).run('log("start"); const step = await agent({ name: "a" }); return step.text');
		expect(added).toEqual(["start"]);
		expect(result.ok).toBe(true);
		expect(result.value).toBe("ran a");
	});

	test("a reserved or malformed global name is refused at construction", () => {
		expect(() => createSandbox({ functions: { console: () => 1 }, globals: ["console"] })).toThrow(
			"reserved",
		);
		expect(() => createSandbox({ functions: { store: () => 1 }, globals: ["store"] })).toThrow(
			"reserved",
		);
		expect(() => createSandbox({ functions: { "a-b": () => 1 }, globals: ["a-b"] })).toThrow(
			"valid identifier",
		);
	});

	test("at most MAX_CONCURRENT sandboxes run; the rest queue", async () => {
		expect(MAX_CONCURRENT).toBe(2);
		const sandbox = createSandbox({
			functions: { hold: async () => sleep(150) },
			timeoutMs: 30_000,
		});
		const results = await Promise.all([
			sandbox.run("await tools.hold({}); return 1"),
			sandbox.run("await tools.hold({}); return 2"),
			sandbox.run("await tools.hold({}); return 3"),
		]);
		expect(results.map((result) => result.value)).toEqual([1, 2, 3]);
		expect(results[0]?.timings.queueMs).toBeLessThan(100);
		expect(results[2]?.timings.queueMs).toBeGreaterThanOrEqual(100);
	});

	test("a run that cannot get a slot within the wait cap fails clearly", async () => {
		const sandbox = createSandbox({
			queueTimeoutMs: 50,
			functions: { hold: async () => sleep(400) },
			timeoutMs: 30_000,
		});
		const held = [sandbox.run("await tools.hold({})"), sandbox.run("await tools.hold({})")];
		await sleep(50);
		const queued = await sandbox.run("return 1");
		expect(queued.ok).toBe(false);
		expect(queued.error?.kind).toBe("queue");
		expect(queued.error?.message).toContain("All 2 sandboxes are busy");
		await Promise.all(held);
	});

	test("aborting a queued run returns at once and frees its queue position", async () => {
		const sandbox = createSandbox({
			queueTimeoutMs: 1_000,
			functions: { hold: async () => sleep(300) },
			timeoutMs: 30_000,
		});
		const held = [sandbox.run("await tools.hold({})"), sandbox.run("await tools.hold({})")];
		await sleep(50);
		const controller = new AbortController();
		const queued = sandbox.run("return 3", { signal: controller.signal });
		await sleep(20);
		const abortedAt = performance.now();
		controller.abort();
		const result = await queued;
		const waited = performance.now() - abortedAt;
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("aborted");
		expect(waited).toBeLessThan(100);
		// The pool still hands out MAX_CONCURRENT slots at once: the aborted waiter kept none.
		await Promise.all(held);
		const after = await Promise.all([sandbox.run("return 4"), sandbox.run("return 5")]);
		expect(after.map((entry) => entry.value)).toEqual([4, 5]);
		for (const entry of after) expect(entry.timings.queueMs).toBeLessThan(1);
	});

	test("close() aborts in-flight runs and refuses new ones", async () => {
		const sandbox = createSandbox({ timeoutMs: 30_000 });
		const running = sandbox.run("while (true) {}");
		await sleep(100);
		await sandbox.close();
		const result = await running;
		expect(result.ok).toBe(false);
		expect(result.error?.kind).toBe("aborted");
		const after = await sandbox.run("return 1");
		expect(after.ok).toBe(false);
		expect(after.error?.message).toBe("Sandbox is closed");
	});

	test("close() also refuses a run that was queued for a slot", async () => {
		// MAX_CONCURRENT runs hold every slot; a third run waits for one of them.
		const sandbox = createSandbox({
			functions: { hold: async () => sleep(200) },
			timeoutMs: 30_000,
		});
		const held = [
			sandbox.run("await tools.hold({}); return 1"),
			sandbox.run("await tools.hold({}); return 2"),
		];
		await sleep(50);
		const queued = sandbox.run("return 3");
		await sleep(10);
		await sandbox.close();
		const result = await queued;
		expect(result.ok).toBe(false);
		expect(result.error?.message).toBe("Sandbox is closed");
		expect((await Promise.all(held)).every((entry) => entry.error?.kind === "aborted")).toBe(true);
	});
});

describe("store", () => {
	test("hands store/load values across runs and returns the updated store", async () => {
		const sandbox = createSandbox({ store: { kept: { n: 1 } } });
		const first = await sandbox.run(
			'store("added", [1, 2]); return { kept: load("kept"), added: load("added") }',
		);
		expect(first.ok).toBe(true);
		expect(first.value).toEqual({ kept: { n: 1 }, added: [1, 2] });
		expect(first.store).toEqual({ kept: { n: 1 }, added: [1, 2] });

		const second = await createSandbox({ store: first.store }).run('return load("added")[1]');
		expect(second.value).toBe(2);
	});

	test("load returns a copy, so mutating it does not bypass store", async () => {
		const sandbox = createSandbox({ store: { value: { n: 1 } } });
		const result = await sandbox.run(
			'const held = load("value"); held.n = 99; return load("value").n',
		);
		expect(result.value).toBe(1);
	});

	test("store(key, undefined) deletes the key", async () => {
		const result = await createSandbox({ store: { gone: true } }).run(
			'store("gone", undefined); return load("gone")',
		);
		expect(result.value).toBeUndefined();
		expect(result.store).toEqual({});
	});

	test("a failed script returns no store, so the caller keeps the previous one", async () => {
		const result = await createSandbox({ store: { kept: 1 } }).run(
			'store("kept", 2); throw new Error("stop")',
		);
		expect(result.ok).toBe(false);
		expect(result.store).toBeUndefined();
	});

	test("a missing store option leaves result.store unset", async () => {
		const result = await createSandbox().run('store("a", 1); return load("a")');
		expect(result.value).toBe(1);
		expect(result.store).toBeUndefined();
	});

	test("the per-value cap fails the script with a clear error", async () => {
		const result = await createSandbox({ store: {} }).run(
			'store("big", "x".repeat(300000)); return "unreachable"',
		);
		expect(result.ok).toBe(false);
		expect(result.error?.name).toBe("RangeError");
		expect(result.error?.message).toContain("over the 262144-character per-value cap");
	});
});
