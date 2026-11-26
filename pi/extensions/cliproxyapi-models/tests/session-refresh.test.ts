import assert from "node:assert/strict";
import test from "node:test";
import cliproxyapiModels, { PROVIDER_ID } from "../index.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<void>;

/** Loads the extension against a proxy that refuses connections, so startup finds no models. */
async function load(): Promise<Handler> {
	const previous = process.env.CLIPROXYAPI_BASE_URL;
	const previousKey = process.env.CLI_PROXY_API_KEY;
	process.env.CLIPROXYAPI_BASE_URL = "http://127.0.0.1:1/v1";
	delete process.env.CLI_PROXY_API_KEY;
	const handlers = new Map<string, Handler>();
	try {
		await cliproxyapiModels({
			registerProvider() {},
			registerCommand() {},
			on(event: string, handler: Handler) {
				handlers.set(event, handler);
			},
		} as never);
	} finally {
		if (previous === undefined) delete process.env.CLIPROXYAPI_BASE_URL;
		else process.env.CLIPROXYAPI_BASE_URL = previous;
		if (previousKey !== undefined) process.env.CLI_PROXY_API_KEY = previousKey;
	}
	const handler = handlers.get("session_start");
	assert.ok(handler, "registers a session_start handler");
	return handler;
}

function registry() {
	const calls: unknown[] = [];
	return {
		calls,
		modelRegistry: {
			async refresh(options: unknown) {
				calls.push(options);
				return { aborted: false, errors: new Map() };
			},
		},
	};
}

test("outside the TUI, a session refreshes the provider so Pi supplies its stored key", async () => {
	const handler = await load();
	const { calls, modelRegistry } = registry();
	await handler({ type: "session_start" }, { mode: "rpc", modelRegistry });
	assert.deepEqual(calls, [{ providers: [PROVIDER_ID], allowNetwork: true, force: true }]);
});

test("the TUI is left to Pi's own startup refresh", async () => {
	const handler = await load();
	const { calls, modelRegistry } = registry();
	await handler({ type: "session_start" }, { mode: "tui", modelRegistry });
	assert.deepEqual(calls, []);
});
