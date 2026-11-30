import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import permissionYolo from "../index.ts";
import { LINK_NAME, yoloAuthorize } from "../link.ts";

const KEY = Symbol.for("@gotgenes/pi-permission-system:session-services");

interface RegistrationCall {
	name: string;
	authorize: unknown;
}

/** A fake permission-system service that records its registrations. */
class FakeService {
	readonly calls: RegistrationCall[] = [];
	disposers = 0;

	registerAuthorizer = (name: string, authorize: unknown): (() => void) => {
		this.calls.push({ name, authorize });
		return () => {
			this.disposers += 1;
		};
	};
}

/** The slice of `ExtensionAPI` the extension touches, event bus and shutdown. */
interface FakePi {
	handlers: Map<string, (data: unknown) => void>;
	shutdown: Array<() => void>;
	on(channel: string, handler: (data: unknown) => void): () => void;
	events: { on: FakePi["on"] };
}

function fakePi(): FakePi {
	const handlers = new Map<string, (data: unknown) => void>();
	const shutdown: Array<() => void> = [];
	const on = (channel: string, handler: (data: unknown) => void) => {
		handlers.set(channel, handler);
		if (channel === "session_shutdown") shutdown.push(handler);
		return () => handlers.delete(channel);
	};
	return { handlers, shutdown, on, events: { on } };
}

/**
 * One extension instance with its own globalThis slot entry. The slot is
 * process-global, so each test publishes and removes its own service under
 * the fixed id its emissions name.
 */
function withInstance(
	run: (helpers: {
		pi: FakePi;
		service: FakeService;
		emit: (data: unknown) => void;
		shutdown: () => void;
	}) => void,
): void {
	const store = globalThis as Record<symbol, unknown>;
	const services = (store[KEY] instanceof Map ? store[KEY] : new Map()) as Map<string, unknown>;
	const saved = store[KEY];
	store[KEY] = services;
	const service = new FakeService();
	services.set("session", service);
	const pi = fakePi();
	permissionYolo(pi as unknown as ExtensionAPI);
	try {
		run({
			pi,
			service,
			emit: (data) => pi.handlers.get("permissions:ready")?.(data),
			shutdown: () => pi.shutdown.forEach((handler) => handler()),
		});
	} finally {
		services.delete("session");
		if (saved === undefined) delete store[KEY];
		else store[KEY] = saved;
	}
}

test("a ready emission registers the yolo link on that node's service", () => {
	withInstance(({ service, emit }) => {
		emit({ sessionId: "session", adjudicatesLocally: true });
		assert.equal(service.calls.length, 1);
		assert.equal(service.calls[0]?.name, LINK_NAME);
		assert.equal(service.calls[0]?.authorize, yoloAuthorize);
	});
});

test("a repeated ready emission registers once (the latch holds)", () => {
	withInstance(({ service, emit }) => {
		emit({ sessionId: "session", adjudicatesLocally: true });
		emit({ sessionId: "session", adjudicatesLocally: true });
		assert.equal(service.calls.length, 1);
	});
});

test("a null sessionId never registers", () => {
	withInstance(({ service, emit }) => {
		emit({ sessionId: null, adjudicatesLocally: true });
		assert.equal(service.calls.length, 0);
	});
});

test("a node with no published service stays inert without throwing", () => {
	withInstance(({ service, emit }) => {
		emit({ sessionId: "unpublished", adjudicatesLocally: true });
		assert.equal(service.calls.length, 0);
	});
});

test("a relaying node (adjudicatesLocally false) registers all the same", () => {
	withInstance(({ service, emit }) => {
		emit({ sessionId: "session", adjudicatesLocally: false });
		assert.equal(service.calls.length, 1);
	});
});

test("a failing registration is caught and retried on the next emission", () => {
	withInstance(({ service, emit }) => {
		const original = service.registerAuthorizer;
		let failFirst = true;
		service.registerAuthorizer = (name, authorize) => {
			if (failFirst) {
				failFirst = false;
				throw new Error("name taken");
			}
			return original(name, authorize);
		};
		emit({ sessionId: "session", adjudicatesLocally: true });
		assert.equal(service.calls.length, 0);
		emit({ sessionId: "session", adjudicatesLocally: true });
		assert.equal(service.calls.length, 1);
	});
});

test("session shutdown disposes and clears the latch for a re-register", () => {
	withInstance(({ service, emit, shutdown }) => {
		emit({ sessionId: "session", adjudicatesLocally: true });
		assert.equal(service.calls.length, 1);
		shutdown();
		assert.equal(service.disposers, 1);
		emit({ sessionId: "session", adjudicatesLocally: true });
		assert.equal(service.calls.length, 2);
	});
});
