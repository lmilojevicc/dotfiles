/**
 * Messages between the sandbox host (the plugin's thread) and the worker that
 * runs one script in a fresh QuickJS VM.
 *
 * Values cross the boundary as JSON strings so a script cannot smuggle live
 * objects (functions, proxies, typed arrays) into the host.
 */

/** A JSON payload the host decodes; malformed JSON fails the run, never the host. */
export type Json = string;

export interface ScriptError {
	/** `queue`: no sandbox slot freed up within the wait cap, so the script never ran. */
	kind: "script" | "deadline" | "aborted" | "sandbox" | "queue";
	name?: string;
	message: string;
	stack?: string;
}

export type HostToWorkerMessage = {
	/** Answer to a `call`: `payload` is JSON for the value, `error` a message. */
	type: "settle";
	id: number;
	ok: boolean;
	payload?: Json;
	error?: string;
};

export type WorkerToHostMessage =
	| { type: "call"; id: number; name: string; args: Json }
	| { type: "log"; text: string }
	| {
			type: "done";
			ok: boolean;
			/** JSON-encoded return value (absent for `undefined`). */
			value?: Json;
			/** JSON object of the store after a successful script. */
			store?: Json;
			error?: ScriptError;
			/** `console.*` lines the output cap dropped. */
			logsDropped?: number;
	  }
	| { type: "crash"; message: string };

export function isHostToWorkerMessage(message: unknown): message is HostToWorkerMessage {
	if (typeof message !== "object" || message === null) return false;
	const candidate = message as { type?: unknown; id?: unknown };
	return (
		candidate.type === "settle" && typeof candidate.id === "number" && Number.isFinite(candidate.id)
	);
}

export function isWorkerToHostMessage(message: unknown): message is WorkerToHostMessage {
	if (typeof message !== "object" || message === null) return false;
	const candidate = message as { type?: unknown };
	return (
		candidate.type === "call" ||
		candidate.type === "log" ||
		candidate.type === "done" ||
		candidate.type === "crash"
	);
}
