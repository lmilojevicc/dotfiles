/**
 * The secrets bridge contract shared with `opencode-secrets`.
 *
 * Nested tool calls never reach core's pipeline (no public entry point on
 * OpenCode 2.4.2), so the `execute.before`/`execute.after` hooks that restore
 * placeholders and scrub results do not run for them. `opencode-secrets`
 * therefore publishes the same two operations on `globalThis`, keyed by a
 * registered symbol, and the bridge calls them around every nested call.
 *
 * The key is a string so that both plugins agree without importing each other;
 * `Symbol.for` makes an independently created symbol identical.
 */
export const SECRETS_BRIDGE_SYMBOL = Symbol.for("opencode-secrets.bridge/v1");

export interface SecretsBridge {
	/** Replace registered placeholders with real values in a nested call's input. */
	restoreInput(tool: string, input: unknown): unknown;
	/** Replace real secret values with placeholders in a nested call's result or error. */
	scrubValue(value: unknown): unknown;
}

/** The published bridge, or `undefined` when `opencode-secrets` is not loaded. */
export function getSecretsBridge(target: object = globalThis): SecretsBridge | undefined {
	const candidate = (target as Record<symbol, unknown>)[SECRETS_BRIDGE_SYMBOL] as
		| Partial<SecretsBridge>
		| undefined;
	if (candidate === undefined || candidate === null) return undefined;
	if (typeof candidate.restoreInput !== "function" || typeof candidate.scrubValue !== "function") {
		return undefined;
	}
	return candidate as SecretsBridge;
}
