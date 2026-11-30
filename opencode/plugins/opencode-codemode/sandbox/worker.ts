/**
 * Sandbox worker: one script, one fresh QuickJS (wasm) VM, one worker thread.
 *
 * The worker exists so a spinning script never blocks the host (an OpenCode
 * server's event loop). The host terminates it as soon as the script settles,
 * the caller aborts, or the hard cap expires; the VM's interrupt handler —
 * driven by a `SharedArrayBuffer` flag plus the deadline — stops scripts that
 * still poll bytecode.
 *
 * Deadline semantics (T8b ruling): the script's own deadline counts *compute*
 * time only. It pauses while the script waits on a host call (oh-my-pi's idea)
 * and resumes when any outstanding call settles, so a slow tool cannot eat a
 * script's budget and compute between settles still counts. A separate hard
 * wall-clock cap covers the whole run, host waits included, and is enforced here
 * and by the host.
 */
import { parentPort, workerData } from "node:worker_threads";
import { JSException, type JSValueHandle, QuickJS } from "quickjs-wasi";
import { preludeSource } from "./prelude.ts";
import type { ScriptError, WorkerToHostMessage } from "./protocol.ts";

export interface SandboxWorkerData {
	code: string;
	/** Host function names; anything else is refused by the host. */
	functionNames: readonly string[];
	/** Host function names also exposed as top-level identifiers. */
	globals: readonly string[];
	/** Compiled `quickjs-wasi/quickjs.wasm`, shared per process by the host. */
	wasm: WebAssembly.Module;
	/** 4-byte flag: non-zero means stop. */
	interrupt: SharedArrayBuffer;
	/** Script deadline in ms, compute time only (`Infinity` disables it). */
	budgetMs: number;
	/** Wall-clock cap in ms for the whole run, host waits included. */
	hardTimeoutMs: number;
	memoryLimitBytes: number;
	/** Cap on `console.*` output and on the returned value, in UTF-8 bytes. */
	maxOutputBytes: number;
	/** JSON of the values `load()` may read; a successful script hands the updated store back. */
	storeJson: string;
}

const MAX_STACK_SIZE = 512 * 1024;

function post(message: WorkerToHostMessage): void {
	parentPort?.postMessage(message);
}

function messageOf(error: unknown): string {
	if (error instanceof Error) return `${error.name}: ${error.message}`;
	return String(error);
}

function bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** JSON `undefined` for a missing value: the host then reports `value: undefined`. */
function encodeValue(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	return JSON.stringify(value);
}

async function main(data: SandboxWorkerData): Promise<void> {
	const interrupt = new Int32Array(data.interrupt);
	const hardEnd = Date.now() + data.hardTimeoutMs;

	// Compute time accounting: `busyMs` holds finished segments, the segment from
	// `segmentAt` to now is the compute time in progress, and nothing accrues while
	// the script waits on a host call. Every settle resumes the accounting: with
	// several calls outstanding the script may keep computing after one of them
	// returns (`const a = tools.slow(); const b = tools.fast(); await b; …`), and
	// that compute must count. The hard cap covers the waits this over-counts.
	let busyMs = 0;
	let segmentAt = performance.now();
	let paused = false;
	let outstanding = 0;
	const budgetLeft = () =>
		data.budgetMs === Number.POSITIVE_INFINITY
			? Number.POSITIVE_INFINITY
			: data.budgetMs - busyMs - (paused ? 0 : performance.now() - segmentAt);
	const pause = () => {
		if (paused) return;
		busyMs += performance.now() - segmentAt;
		paused = true;
	};
	const resume = () => {
		if (!paused) return;
		segmentAt = performance.now();
		paused = false;
	};

	const stopped = () =>
		Atomics.load(interrupt, 0) !== 0 || Date.now() > hardEnd || budgetLeft() <= 0;

	/** Which limit stopped the script, as a message the caller can act on. */
	const stopReason = (): ScriptError => {
		if (Atomics.load(interrupt, 0) !== 0) {
			return { kind: "aborted", name: "Error", message: "Script stopped: the call was cancelled" };
		}
		if (Date.now() >= hardEnd) {
			return {
				kind: "deadline",
				name: "Error",
				message: `Script exceeded its ${data.hardTimeoutMs} ms hard cap (host calls included)`,
			};
		}
		return {
			kind: "deadline",
			name: "Error",
			message: `Script exceeded its ${data.budgetMs} ms deadline`,
		};
	};

	let logsDropped = 0;
	let logBytes = 0;
	let done: { ok: boolean; payload?: unknown } | undefined;
	let storeJson = "";
	let finished = false;

	const finish = (error: ScriptError | undefined, value?: string) => {
		if (finished) return;
		finished = true;
		post({
			type: "done",
			ok: error === undefined,
			...(error === undefined ? { value } : { error }),
			...(error === undefined && storeJson !== "" ? { store: storeJson } : {}),
			...(logsDropped > 0 ? { logsDropped } : {}),
		});
	};

	const finishFromException = (error: unknown) => {
		// `executePendingJobs` reports an interrupt as a plain
		// `Error: Job execution error: InternalError: interrupted`, the eval entry points as a
		// `JSException`; both mean the VM was stopped. A script that runs and throws never reaches
		// here (the prelude reports it through `bridge("done", …)`), but a source that does not
		// compile does: QuickJS throws a `SyntaxError` from `evalCode` with its location in the
		// stack (`at script.js:LINE:COLUMN`), which `code.ts` renders under the message.
		if (error instanceof Error && error.message.includes("interrupted")) {
			finish(stopReason());
			return;
		}
		if (error instanceof JSException) {
			finish({
				kind: "script",
				name: error.name,
				message: error.message,
				...(error.stack === undefined ? {} : { stack: error.stack }),
			});
			return;
		}
		finish({ kind: "sandbox", name: "Error", message: messageOf(error) });
	};

	/** Turns the prelude's `done` report into the worker's final message. */
	const finishFromDone = (): boolean => {
		if (done === undefined) return false;
		if (!done.ok) {
			const payload = done.payload as { name?: string; message?: string; stack?: string };
			finish({
				kind: "script",
				name: payload?.name ?? "Error",
				message: payload?.message ?? "Script failed",
				...(payload?.stack === undefined ? {} : { stack: payload.stack }),
			});
			return true;
		}
		const value = encodeValue(done.payload);
		if (value !== undefined && bytes(value) > data.maxOutputBytes) {
			finish({
				kind: "script",
				name: "RangeError",
				message: `Script returned ${bytes(value)} bytes of JSON, over the ${data.maxOutputBytes}-byte output cap; return less data or summarise it`,
			});
			return true;
		}
		finish(undefined, value);
		return true;
	};

	const vm = await QuickJS.create({
		wasm: data.wasm,
		memoryLimit: data.memoryLimitBytes,
		// Without a guard, deep recursion overflows the wasm stack and traps instead of throwing a
		// catchable RangeError.
		maxStackSize: MAX_STACK_SIZE,
		interruptHandler: stopped,
	});

	const bridge = vm.newFunction("__bridge", (kind, a, b, c) => {
		switch (kind.toString()) {
			case "call": {
				// Build the message before counting the call. A host call that never reaches the host can
				// never settle, and `drain()` would then wait for it until the hard cap instead of failing
				// fast with a script error.
				let call: WorkerToHostMessage;
				try {
					call = { type: "call", id: a.toNumber(), name: b.toString(), args: c.toString() };
				} catch (error) {
					finish({
						kind: "script",
						name: "Error",
						message: `The sandbox could not encode a host call: ${messageOf(error)}`,
					});
					break;
				}
				outstanding++;
				pause();
				post(call);
				break;
			}
			case "log": {
				const text = a.toString();
				const size = bytes(text);
				if (logBytes + size > data.maxOutputBytes) {
					logsDropped++;
					break;
				}
				logBytes += size;
				post({ type: "log", text });
				break;
			}
			case "done":
				done = {
					ok: a.toBoolean(),
					payload: b === undefined || b.isUndefined ? undefined : JSON.parse(b.toString()),
				};
				if (c !== undefined && !c.isUndefined) storeJson = c.toString();
				break;
		}
		return vm.undefined;
	});
	vm.setProp(vm.global, "__bridge", bridge);

	// The prelude's `store`/`load` read this once and delete it, like `__bridge`.
	vm.setProp(vm.global, "__store", vm.newString(data.storeJson));

	const api = vm.evalCode(preludeSource(), "prelude.js");
	const settle = api.getProp("settle");
	const run = api.getProp("run");

	/** Run queued jobs, then fail a script that waits on nothing that can resume it. */
	const drain = () => {
		if (finished) return;
		try {
			vm.executePendingJobs();
		} catch (error) {
			finishFromException(error);
			return;
		}
		if (finishFromDone()) return;
		if (outstanding > 0) return;
		// No host call is in flight and the script has not returned: the sandbox has no timers,
		// no I/O and only the bridge, so nothing can resume it.
		finish({
			kind: "script",
			name: "Error",
			message:
				"Script awaits a promise that can never settle (the sandbox has no timers, I/O or network)",
		});
	};

	parentPort?.on("message", (message: unknown) => {
		const settleMessage = message as { type?: unknown; id?: unknown } | null;
		if (finished || settleMessage?.type !== "settle" || typeof settleMessage.id !== "number") {
			return;
		}
		const { id, ok, payload, error } = message as {
			id: number;
			ok: boolean;
			payload?: string;
			error?: string;
		};
		try {
			vm.withScope(() =>
				vm
					.callFunction(
						settle,
						api,
						vm.newNumber(id),
						ok ? vm.true : vm.false,
						vm.newString(payload ?? JSON.stringify({ message: error ?? "host call failed" })),
					)
					.dispose(),
			);
		} catch (failure) {
			finishFromException(failure);
			return;
		}
		if (--outstanding <= 0) outstanding = 0;
		// Any settle may let the script run again, even while another call is still out.
		resume();
		drain();
	});

	// `store`/`load` are always bound (the prelude owns them, so a script can call them without
	// awaiting); the configured globals follow. The wrapper's line 1 is the script's line 1, so
	// stack traces report the script's own lines.
	const bindings = ["store", "load", ...data.globals].join(", ");
	let script: JSValueHandle;
	try {
		script = vm.evalCode(
			`(async ({${bindings}}, tools, console) => {${data.code}\n})`,
			"script.js",
		);
	} catch (error) {
		// A syntax error is the script's fault, not a sandbox failure: report it as `script`, with the
		// QuickJS message and the line/column its stack carries, so the model can fix the source.
		finishFromException(error);
		return;
	}

	try {
		vm.callFunction(run, api, script, vm.newString(JSON.stringify([...data.globals]))).dispose();
	} catch (error) {
		finishFromException(error);
		return;
	}
	if (finishFromDone()) return;
	drain();
}

if (parentPort !== null) {
	main(workerData as SandboxWorkerData).catch((error) => {
		post({ type: "crash", message: messageOf(error) });
	});
}
