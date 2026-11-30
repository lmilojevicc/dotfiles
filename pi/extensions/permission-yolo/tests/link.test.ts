import assert from "node:assert/strict";
import test from "node:test";
import { LINK_NAME, resolveYoloService, yoloAuthorize } from "../link.ts";

const KEY = Symbol.for("@gotgenes/pi-permission-system:session-services");

function registration(impl: (name: string, authorize: unknown) => () => void = () => () => {}): {
	registerAuthorizer: unknown;
} {
	return { registerAuthorizer: impl };
}

function cleanUp(sessionIds: string[]): void {
	const services = (globalThis as Record<symbol, unknown>)[KEY];
	if (services instanceof Map) {
		for (const id of sessionIds) services.delete(id);
	}
}

test("yoloAuthorize allows every ask it is consulted on", async () => {
	assert.deepEqual(await yoloAuthorize(), { kind: "allow" });
});

test("the chain link is registered under the documented name", () => {
	assert.equal(LINK_NAME, "yolo");
});

test("resolveYoloService is undefined without a published slot", () => {
	const store = globalThis as Record<symbol, unknown>;
	const saved = store[KEY];
	delete store[KEY];
	try {
		assert.equal(resolveYoloService("session"), undefined);
	} finally {
		if (saved !== undefined) store[KEY] = saved;
	}
});

test("resolveYoloService tolerates a slot that is not a map", () => {
	const store = globalThis as Record<symbol, unknown>;
	const saved = store[KEY];
	store[KEY] = "not a map";
	try {
		assert.equal(resolveYoloService("session"), undefined);
	} finally {
		store[KEY] = saved;
	}
});

test("resolveYoloService finds the service the node published", () => {
	const store = globalThis as Record<symbol, unknown>;
	const saved = store[KEY];
	const services = new Map();
	store[KEY] = services;
	const service = registration();
	services.set("present", service);
	try {
		assert.equal(resolveYoloService("present"), service);
		assert.equal(resolveYoloService("absent"), undefined);
	} finally {
		store[KEY] = saved;
	}
});

test("resolveYoloService rejects a service without registerAuthorizer", () => {
	const store = globalThis as Record<symbol, unknown>;
	const saved = store[KEY];
	const services = new Map();
	store[KEY] = services;
	services.set("stale", { registerAuthorizer: "not a function" });
	services.set("empty", {});
	try {
		assert.equal(resolveYoloService("stale"), undefined);
		assert.equal(resolveYoloService("empty"), undefined);
	} finally {
		store[KEY] = saved;
		cleanUp(["stale", "empty"]);
	}
});
