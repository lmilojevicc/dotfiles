/**
 * Guest prelude, evaluated in the QuickJS VM before the script runs.
 *
 * It hands the script `tools` (one async function per host function), `console`
 * (captured, never written to the host), `store`/`load` (JSON values kept across
 * scripts by the caller) and, when the host configured any, one top-level
 * binding per host global. Everything it needs arrives through the single
 * `__bridge` function, which it deletes so the script cannot reach it.
 *
 * The host never reads a QuickJS promise: the script's outcome travels back
 * through `bridge("done", …)` as JSON, and a successful script also hands back
 * the store's final state. Copied structurally from the T8a spike
 * (`opencode-codemode-spike/sandbox.ts`), which pinned this shape down on 2.4.2.
 */
export const PRELUDE_SOURCE = `(() => {
	const bridge = globalThis.__bridge;
	delete globalThis.__bridge;
	let seq = 0;
	const pending = new Map();
	const invoke = (name) => (input) =>
		new Promise((resolve, reject) => {
			const id = ++seq;
			pending.set(id, { resolve, reject });
			bridge("call", id, name, JSON.stringify(input === undefined ? {} : input));
		});
	const tools = new Proxy(Object.create(null), {
		get(_target, name) {
			if (typeof name !== "string") return undefined;
			// A bare "tools" must not look thenable to \`await\`.
			if (name === "then") return undefined;
			return invoke(name);
		},
		has(_target, name) {
			return typeof name === "string" && name !== "then";
		},
	});
	const join = (args) => args.map((a) => {
		if (typeof a === "string") return a;
		try { return JSON.stringify(a); } catch { return String(a); }
	}).join(" ");
	const console = {
		log: (...a) => bridge("log", join(a), ""),
		info: (...a) => bridge("log", join(a), ""),
		warn: (...a) => bridge("log", join(a), ""),
		error: (...a) => bridge("log", join(a), ""),
	};
	const raw = globalThis.__store;
	delete globalThis.__store;
	const state = (() => { try { return JSON.parse(raw === undefined ? "{}" : raw); } catch { return {}; } })();
	const sizeOf = (value) => { const json = JSON.stringify(value); return json === undefined ? 0 : json.length; };
	let totalChars = 0;
	for (const key of Object.keys(state)) totalChars += sizeOf(state[key]);
	const store = (key, value) => {
		if (typeof key !== "string") throw new Error("store(key, value): the key must be a string");
		const previous = Object.prototype.hasOwnProperty.call(state, key) ? sizeOf(state[key]) : 0;
		if (value === undefined) {
			if (!Object.prototype.hasOwnProperty.call(state, key)) return;
			delete state[key];
			totalChars -= previous;
			return;
		}
		const json = JSON.stringify(value);
		if (json === undefined) throw new Error("store(key, value): the value must be JSON-serializable");
		if (json.length > __STORE_MAX_VALUE_CHARS__) {
			throw new RangeError("store(\\"" + key + "\\") is " + json.length + " characters of JSON, over the __STORE_MAX_VALUE_CHARS__-character per-value cap");
		}
		if (totalChars - previous + json.length > __STORE_MAX_TOTAL_CHARS__) {
			throw new RangeError("store(\\"" + key + "\\") would put the store at " + (totalChars - previous + json.length) + " characters of JSON, over the __STORE_MAX_TOTAL_CHARS__-character cap; store less data or summarise it");
		}
		state[key] = JSON.parse(json);
		totalChars = totalChars - previous + json.length;
	};
	const load = (key) => {
		if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(state, key)) return undefined;
		return JSON.parse(JSON.stringify(state[key]));
	};
	const describe = (error) => {
		if (error instanceof Error) return { name: error.name, message: error.message, stack: error.stack };
		return { name: "Error", message: String(error) };
	};
	const encode = (value) => {
		if (value === undefined) return undefined;
		try {
			const json = JSON.stringify(value);
			return json === undefined ? { unsupported: typeof value } : JSON.parse(json);
		} catch {
			return { unsupported: String(value) };
		}
	};
	const settle = (id, ok, payload) => {
		const entry = pending.get(id);
		if (!entry) return;
		pending.delete(id);
		if (ok) entry.resolve(payload === undefined ? undefined : JSON.parse(payload));
		else entry.reject(new Error(payload === undefined ? "host call failed" : JSON.parse(payload).message));
	};
	const run = async (fn, names) => {
		try {
			const globals = Object.create(null);
			globals.store = store;
			globals.load = load;
			for (const name of JSON.parse(names === undefined ? "[]" : names)) globals[name] = invoke(name);
			const value = await fn(globals, tools, console);
			bridge("done", true, JSON.stringify(encode(value)), JSON.stringify(state));
		} catch (error) {
			bridge("done", false, JSON.stringify(describe(error)), "");
		}
	};
	return { settle, run };
})();`;

/**
 * The store caps, substituted into the prelude. Same numbers as Pi's codemode
 * store: one value may hold 256 KiB of JSON and all values together 1 MiB.
 */
export const STORE_MAX_VALUE_CHARS = 262_144;
export const STORE_MAX_TOTAL_CHARS = 1_048_576;

/** The prelude with its store caps filled in. */
export function preludeSource(): string {
	return PRELUDE_SOURCE.replaceAll(
		"__STORE_MAX_VALUE_CHARS__",
		String(STORE_MAX_VALUE_CHARS),
	).replaceAll("__STORE_MAX_TOTAL_CHARS__", String(STORE_MAX_TOTAL_CHARS));
}
