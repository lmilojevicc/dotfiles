/**
 * Host side of the sandbox.
 *
 * `createSandbox({ functions })` returns a reusable sandbox whose `run(code)`
 * executes a script in a fresh QuickJS (wasm) VM inside a worker thread. The
 * sandbox knows nothing about tools, secrets or OpenCode: every capability the
 * script has is a host function the caller passes in, and each is an async call
 * over `postMessage`, so a slow host call never counts against the script's
 * deadline.
 *
 * Limits (all overridable per sandbox):
 * - script deadline (compute time only; paused while the script waits on host
 *   calls and resumed when any of them settles),
 * - hard wall-clock cap for the whole run, host waits included,
 * - QuickJS heap cap,
 * - console and return-value byte caps,
 * - a JSON store (`store(key, value)` / `load(key)`) the caller hands in and gets
 *   back after a successful run; nothing is written anywhere by the sandbox,
 * - 2 concurrent sandboxes per process; further runs queue with a wait cap.
 *
 * A runaway script cannot wedge the host: the host terminates the worker on
 * abort, on the hard cap, and as soon as the script settles.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type { HostToWorkerMessage, ScriptError } from "./protocol.ts";
import { isWorkerToHostMessage } from "./protocol.ts";

export type SandboxFunction = (args: unknown, context: SandboxCallContext) => unknown;

export interface SandboxCallContext {
	/** Aborted when the run ends (script finished, deadline, hard cap or caller abort). */
	readonly signal: AbortSignal;
}

export interface SandboxOptions {
	/** Capabilities exposed to scripts as `await tools.<name>(args)`. */
	functions?: Record<string, SandboxFunction>;
	/**
	 * Function names additionally bound as top-level identifiers, for host helpers
	 * that read like syntax (`await agent({ … })`). Must be valid identifiers and
	 * may not shadow the guest globals.
	 */
	globals?: readonly string[];
	/** Script deadline in ms, compute time only. Default 60 s; `Infinity` disables it. */
	timeoutMs?: number;
	/** Wall-clock cap in ms for one run, host waits included. Default `timeoutMs × 3`. */
	hardTimeoutMs?: number;
	/** QuickJS heap cap per script. Default 256 MiB. */
	memoryLimitBytes?: number;
	/** Cap on `console.*` output and on the returned value, in UTF-8 bytes. Default 1 MiB. */
	maxOutputBytes?: number;
	/** How long a run waits for a free sandbox slot. Default 60 s. */
	queueTimeoutMs?: number;
	/**
	 * JSON values a script reads with `load(key)` and writes with `store(key, value)`. When set, a
	 * successful run returns the updated object as `SandboxResult.store`; a failed run returns
	 * nothing, so the caller can keep the previous state (Pi's store semantics).
	 */
	store?: Record<string, unknown>;
	/** Worker entry point; only needed when this package is bundled. */
	workerUrl?: string | URL;
}

export interface SandboxRunOptions {
	signal?: AbortSignal;
	/** Overrides the sandbox default for this run. */
	timeoutMs?: number;
}

export interface SandboxCall {
	name: string;
	/**
	 * `ok`/`error` once the host call settled; `discarded` when the script finished without awaiting it
	 * (the host still runs it, but its result never reaches the script); `cancelled` when the run was
	 * stopped before it settled.
	 */
	status: "ok" | "error" | "cancelled" | "discarded";
	durationMs: number;
}

export interface SandboxResult {
	ok: boolean;
	/** The script's `return` value after a JSON round trip. */
	value?: unknown;
	/** `console.*` lines in order, capped by `maxOutputBytes`. */
	logs: string[];
	/** Nested host calls the script made, in order. */
	calls: SandboxCall[];
	/** The store after a successful run; only set when the sandbox was given a `store`. */
	store?: Record<string, unknown>;
	error?: ScriptError;
	/** `console.*` lines the output cap dropped. */
	logsDropped?: number;
	timings: { queueMs: number; wallMs: number };
}

export interface Sandbox {
	/** Callable function names, sorted. */
	readonly functions: readonly string[];
	run(code: string, options?: SandboxRunOptions): Promise<SandboxResult>;
	/** Aborts every in-flight run, drops queued runs and refuses new ones. */
	close(): Promise<void>;
}

/** Sandboxes per process; Pi parity (`PI_CODEMODE_MAX_WORKERS`, 2 shared by every session). */
export const MAX_CONCURRENT = 2;

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_HARD_TIMEOUT_MS = 600_000;
const DEFAULT_MEMORY_BYTES = 256 * 1024 * 1024;
const DEFAULT_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_QUEUE_TIMEOUT_MS = 60_000;
/**
 * Grace before the host terminates a worker itself: the worker's interrupt handler normally ends a
 * runaway script at the hard cap with a proper error, and the host is the backstop for a VM that
 * does not poll bytecode (for example a script waiting on a host call that never returns).
 */
const BACKSTOP_SLACK_MS = 250;

const RESERVED_GLOBALS = new Set([
	"tools",
	"console",
	// Bound by the prelude itself.
	"store",
	"load",
	"globalThis",
	"undefined",
	"null",
	"true",
	"false",
	"NaN",
	"Infinity",
	"eval",
	"arguments",
	"await",
	"yield",
	"let",
	"var",
	"const",
	"function",
	"class",
	"return",
	"new",
	"this",
	"super",
	"import",
	"export",
]);
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * One compiled wasm module per process: compiling the ~620 KB binary is the
 * dominant cold-start cost, and every worker instantiates its VM from it.
 */
let modulePromise: Promise<WebAssembly.Module> | undefined;

export function quickjsModule(path?: string): Promise<WebAssembly.Module> {
	if (modulePromise === undefined) {
		const resolved = path ?? createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");
		modulePromise = (async () => WebAssembly.compile(readFileSync(resolved)))().catch((error) => {
			modulePromise = undefined;
			throw error;
		});
	}
	return modulePromise;
}

// ---------------------------------------------------------------------------
// Slot pool: at most MAX_CONCURRENT sandboxes run at once, others queue FIFO.
// ---------------------------------------------------------------------------

let slotsInUse = 0;
const slotWaiters: { grant: () => void; timer: ReturnType<typeof setTimeout> }[] = [];

/** A granted slot (`release`) or why the wait for one ended. */
type SlotGrant = { release: () => void } | { reason: "timeout" | "aborted" };

/**
 * Waits for a free slot. An aborted wait ends at once and leaves the queue: it never takes the slot a
 * later run is waiting for, and it does not wait for the current holders to finish.
 */
function acquireSlot(waitMs: number, signal?: AbortSignal): Promise<SlotGrant> {
	const take = (): SlotGrant => {
		slotsInUse++;
		let released = false;
		return {
			release: () => {
				if (released) return;
				released = true;
				slotsInUse--;
				const next = slotWaiters.shift();
				if (next === undefined) return;
				clearTimeout(next.timer);
				next.grant();
			},
		};
	};
	if (signal?.aborted) return Promise.resolve({ reason: "aborted" });
	if (slotsInUse < MAX_CONCURRENT) return Promise.resolve(take());
	return new Promise((resolve) => {
		let settled = false;
		const settle = (grant: SlotGrant) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			resolve(grant);
		};
		const leave = () => {
			const index = slotWaiters.indexOf(waiter);
			if (index !== -1) slotWaiters.splice(index, 1);
		};
		const onAbort = () => {
			clearTimeout(waiter.timer);
			leave();
			settle({ reason: "aborted" });
		};
		const waiter = {
			grant: () => settle(take()),
			timer: setTimeout(() => {
				leave();
				settle({ reason: "timeout" });
			}, waitMs),
		};
		slotWaiters.push(waiter);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

export function createSandbox(options: SandboxOptions = {}): Sandbox {
	const functions = new Map<string, SandboxFunction>(Object.entries(options.functions ?? {}));
	const globals = [...(options.globals ?? [])];
	for (const name of globals) {
		if (!IDENTIFIER.test(name))
			throw new Error(`Sandbox global "${name}" is not a valid identifier`);
		if (RESERVED_GLOBALS.has(name)) throw new Error(`Sandbox global "${name}" is reserved`);
		if (!functions.has(name)) throw new Error(`Sandbox global "${name}" has no function`);
	}
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const hardTimeoutMs =
		options.hardTimeoutMs ??
		(Number.isFinite(timeoutMs)
			? Math.max(timeoutMs * 3, timeoutMs + 1_000)
			: DEFAULT_HARD_TIMEOUT_MS);
	const memoryLimitBytes = options.memoryLimitBytes ?? DEFAULT_MEMORY_BYTES;
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES;
	const queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
	const storeConfigured = options.store !== undefined;
	const initialStore = JSON.stringify(options.store ?? {});
	const workerUrl = options.workerUrl ?? defaultWorkerUrl();
	const active = new Set<AbortController>();
	let closed = false;

	const run = async (code: string, runOptions: SandboxRunOptions = {}): Promise<SandboxResult> => {
		const queueStart = performance.now();
		const empty = { logs: [] as string[], calls: [] as SandboxCall[] };
		const closedResult = (queueMs: number): SandboxResult => ({
			ok: false,
			...empty,
			error: { kind: "sandbox", name: "Error", message: "Sandbox is closed" },
			timings: { queueMs, wallMs: 0 },
		});
		if (closed) return closedResult(0);
		// The slot wait is raced against the run's signal: an aborted run returns `aborted` at once and
		// its queue position goes to the next run instead of being held until a holder finishes.
		const grant = await acquireSlot(queueTimeoutMs, runOptions.signal);
		const queueMs = performance.now() - queueStart;
		if ("reason" in grant) {
			if (grant.reason === "aborted") {
				return {
					ok: false,
					...empty,
					error: {
						kind: "aborted",
						name: "Error",
						message: "Script stopped: the call was cancelled",
					},
					timings: { queueMs, wallMs: 0 },
				};
			}
			return {
				ok: false,
				...empty,
				error: {
					kind: "queue",
					name: "Error",
					message: `All ${MAX_CONCURRENT} sandboxes are busy and none freed up within ${queueTimeoutMs} ms`,
				},
				timings: { queueMs, wallMs: 0 },
			};
		}
		// A close() while this run waited for a slot still refuses it: the doc above promises that
		// close() stops every in-flight run, queued ones included.
		if (closed) {
			grant.release();
			return closedResult(queueMs);
		}
		try {
			return await runOnce(code, runOptions, queueMs);
		} finally {
			grant.release();
		}
	};

	const runOnce = async (
		code: string,
		runOptions: SandboxRunOptions,
		queueMs: number,
	): Promise<SandboxResult> => {
		const wallStart = performance.now();
		const logs: string[] = [];
		const calls: SandboxCall[] = [];
		/** Calls still waiting for the host, with their start time, so a finish can report them. */
		const waiting = new Map<SandboxCall, number>();
		const budgetMs = runOptions.timeoutMs ?? timeoutMs;
		if (runOptions.signal?.aborted) {
			return {
				ok: false,
				logs,
				calls,
				error: {
					kind: "aborted",
					name: "Error",
					message: "Script stopped: the call was cancelled",
				},
				timings: { queueMs, wallMs: 0 },
			};
		}

		let wasm: WebAssembly.Module;
		try {
			wasm = await quickjsModule();
		} catch (error) {
			return {
				ok: false,
				logs,
				calls,
				error: {
					kind: "sandbox",
					name: "Error",
					message: `Failed to load QuickJS: ${error instanceof Error ? error.message : String(error)}`,
				},
				timings: { queueMs, wallMs: performance.now() - wallStart },
			};
		}
		if (runOptions.signal?.aborted) {
			return {
				ok: false,
				logs,
				calls,
				error: {
					kind: "aborted",
					name: "Error",
					message: "Script stopped: the call was cancelled",
				},
				timings: { queueMs, wallMs: performance.now() - wallStart },
			};
		}

		const interrupt = new SharedArrayBuffer(4);
		const controller = new AbortController();
		active.add(controller);
		const pending = new Map<number, AbortController>();

		return await new Promise<SandboxResult>((resolve) => {
			let settled = false;
			let worker: Worker | undefined;
			const timer = setTimeout(() => {
				finish({
					ok: false,
					logs,
					calls,
					error: {
						kind: "deadline",
						name: "Error",
						message: `Script exceeded its ${hardTimeoutMs} ms hard cap (host calls included)`,
					},
					timings: { queueMs, wallMs: performance.now() - wallStart },
				});
			}, hardTimeoutMs + BACKSTOP_SLACK_MS);

			const cleanup = () => {
				clearTimeout(timer);
				runOptions.signal?.removeEventListener("abort", onAbort);
				controller.signal.removeEventListener("abort", onAbort);
				active.delete(controller);
				for (const call of pending.values()) call.abort();
				pending.clear();
			};

			const finish = (result: SandboxResult) => {
				if (settled) return;
				settled = true;
				// The calls as they stand now, copied: a host call that settles after the script returned (it
				// was never awaited) would otherwise rewrite the metadata of a result already handed out.
				const endedAt = performance.now();
				const stopped = result.error?.kind === "aborted" || result.error?.kind === "deadline";
				const snapshot = calls.map((call) => {
					const startedAt = waiting.get(call);
					if (startedAt === undefined) return { ...call };
					return {
						name: call.name,
						status: stopped ? "cancelled" : "discarded",
						durationMs: endedAt - startedAt,
					} satisfies SandboxCall;
				});
				cleanup();
				Atomics.store(new Int32Array(interrupt), 0, 1);
				void worker?.terminate().catch(() => undefined);
				resolve({ ...result, calls: snapshot });
			};

			const onAbort = () =>
				finish({
					ok: false,
					logs,
					calls,
					error: {
						kind: "aborted",
						name: "Error",
						message: "Script stopped: the call was cancelled",
					},
					timings: { queueMs, wallMs: performance.now() - wallStart },
				});

			try {
				worker = new Worker(workerUrl, {
					workerData: {
						code,
						functionNames: [...functions.keys()],
						globals,
						wasm,
						interrupt,
						budgetMs,
						hardTimeoutMs,
						memoryLimitBytes,
						maxOutputBytes,
						storeJson: initialStore,
					},
				});
			} catch (error) {
				finish({
					ok: false,
					logs,
					calls,
					error: {
						kind: "sandbox",
						name: "Error",
						message: `Failed to start the sandbox worker: ${error instanceof Error ? error.message : String(error)}`,
					},
					timings: { queueMs, wallMs: performance.now() - wallStart },
				});
				return;
			}

			const finishError = (error: ScriptError) =>
				finish({
					ok: false,
					logs,
					calls,
					error,
					timings: { queueMs, wallMs: performance.now() - wallStart },
				});

			const handleCall = async (message: { id: number; name: string; args: string }) => {
				const call: SandboxCall = { name: message.name, status: "cancelled", durationMs: 0 };
				calls.push(call);
				const startedAt = performance.now();
				waiting.set(call, startedAt);
				const callController = new AbortController();
				pending.set(message.id, callController);
				let reply: HostToWorkerMessage;
				try {
					const fn = functions.get(message.name);
					if (fn === undefined) {
						const available = [...functions.keys()].sort().join(", ");
						throw new Error(
							`Unknown host function "${message.name}". Available: ${available === "" ? "(none)" : available}`,
						);
					}
					let args: unknown;
					try {
						args = message.args === "" ? undefined : JSON.parse(message.args);
					} catch {
						throw new Error(`Arguments for "${message.name}" are not valid JSON`);
					}
					if (settled) return;
					const value = await fn(args, {
						signal: AbortSignal.any([controller.signal, callController.signal]),
					});
					const payload = value === undefined ? undefined : JSON.stringify(value);
					reply = {
						type: "settle",
						id: message.id,
						ok: true,
						...(payload === undefined ? {} : { payload }),
					};
					call.status = "ok";
				} catch (error) {
					reply = {
						type: "settle",
						id: message.id,
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					};
					call.status = "error";
				} finally {
					pending.delete(message.id);
					waiting.delete(call);
					call.durationMs = performance.now() - startedAt;
				}
				if (settled) return;
				worker?.postMessage(reply);
			};

			worker.on("message", (message: unknown) => {
				if (settled) return;
				if (!isWorkerToHostMessage(message)) {
					finishError({
						kind: "sandbox",
						name: "Error",
						message: "Unknown message from the sandbox worker",
					});
					return;
				}
				switch (message.type) {
					case "call":
						void handleCall(message);
						break;
					case "log":
						logs.push(message.text);
						break;
					case "crash":
						finishError({ kind: "sandbox", name: "Error", message: message.message });
						break;
					case "done": {
						if (!message.ok) {
							finish({
								ok: false,
								logs,
								calls,
								...(message.error === undefined ? {} : { error: message.error }),
								...(message.logsDropped === undefined ? {} : { logsDropped: message.logsDropped }),
								timings: { queueMs, wallMs: performance.now() - wallStart },
							});
							return;
						}
						let value: unknown;
						if (message.value !== undefined) {
							try {
								value = JSON.parse(message.value);
							} catch {
								finishError({
									kind: "sandbox",
									name: "Error",
									message: "Script return value is not valid JSON",
								});
								return;
							}
						}
						let scriptStore: Record<string, unknown> | undefined;
						if (message.store !== undefined) {
							try {
								const decoded = JSON.parse(message.store) as unknown;
								if (decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)) {
									scriptStore = decoded as Record<string, unknown>;
								}
							} catch {
								finishError({
									kind: "sandbox",
									name: "Error",
									message: "Script store is not valid JSON",
								});
								return;
							}
						}
						finish({
							ok: true,
							value,
							logs,
							calls,
							...(storeConfigured && scriptStore !== undefined ? { store: scriptStore } : {}),
							...(message.logsDropped === undefined ? {} : { logsDropped: message.logsDropped }),
							timings: { queueMs, wallMs: performance.now() - wallStart },
						});
						break;
					}
				}
			});
			worker.on("error", (error: Error) =>
				finishError({
					kind: "sandbox",
					name: error.name,
					message: error.message,
					stack: error.stack,
				}),
			);
			worker.on("exit", (code) => {
				if (settled) return;
				finishError({
					kind: "sandbox",
					name: "Error",
					message: `Sandbox worker exited with code ${code} before the script settled`,
				});
			});

			if (runOptions.signal) runOptions.signal.addEventListener("abort", onAbort, { once: true });
			controller.signal.addEventListener("abort", onAbort, { once: true });
		});
	};

	return {
		functions: [...functions.keys()].sort(),
		run,
		async close() {
			closed = true;
			// Aborting removes the controller from `active` (via finish), which is safe while
			// iterating a Set.
			for (const controller of active) controller.abort();
		},
	};
}

/**
 * The worker entry. `.ts` when running from source (plugins are loaded from disk
 * as TypeScript), `.js` when this module was compiled.
 */
function defaultWorkerUrl(): URL {
	return new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);
}

export type { ScriptError } from "./protocol.ts";
