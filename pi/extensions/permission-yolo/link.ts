/**
 * The decision core of permission-yolo, kept free of Pi imports so tests run
 * it directly.
 *
 * The link allows every `ask` the pi-permission-system consults it on. A `deny`
 * never reaches a chain link — the gate decides it before adjudication — and
 * the chain owner's delegation envelope caps this link's `allow` on the `path`
 * and `external_directory` surface families, so the JSON deny list and any
 * future tightening of those two surfaces keep deciding for themselves
 * (src/authority/delegation-envelope.ts upstream).
 */

/** The `authorizerChain` name this extension registers under. */
export const LINK_NAME = "yolo";

/**
 * The verdict one ask gets: allow, always.
 *
 * Deny-preserving is not this function's job: denies are settled in the gate
 * before any link is consulted, and the envelope downgrades this allow to a
 * defer on the excluded surface families, so the prompt — not the link —
 * answers those.
 */
export async function yoloAuthorize(): Promise<{ kind: "allow" }> {
	return { kind: "allow" };
}

/**
 * The slice of the permission system's published service this extension
 * needs: registration only. Structurally typed, because the full
 * `PermissionsService` type lives in a package a local extension cannot
 * resolve by bare specifier (it is installed under `<agentDir>/npm/`, never
 * in this repo's tree).
 */
export interface YoloRegistration {
	registerAuthorizer(name: string, authorize: typeof yoloAuthorize): () => void;
}

/**
 * globalThis slot the permission system publishes its session-keyed services
 * under (ADR 0012). A `Symbol.for()` key is process-global by spec, so it is
 * shared even though jiti loads every extension as its own module copy.
 */
const SESSION_SERVICES_KEY = Symbol.for("@gotgenes/pi-permission-system:session-services");

/**
 * The node whose session id `permissions:ready` announced, resolved from the
 * process-global slot, or `undefined` when it published no service (or a
 * version too old to carry a `registerAuthorizer`).
 *
 * Read per emission, never cached: the permission system republishes a fresh
 * service per `/reload` generation, and a cached reference would register
 * into a dead registry.
 */
export function resolveYoloService(sessionId: string): YoloRegistration | undefined {
	const store = globalThis as Record<symbol, unknown>;
	const services = store[SESSION_SERVICES_KEY];
	if (!(services instanceof Map)) return undefined;
	const service = services.get(sessionId);
	if (typeof service !== "object" || service === null) return undefined;
	return typeof (service as YoloRegistration).registerAuthorizer === "function"
		? (service as YoloRegistration)
		: undefined;
}
