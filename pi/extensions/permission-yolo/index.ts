/**
 * permission-yolo: silence every `ask` the pi-permission-system would raise,
 * without touching its package source and without a per-session flag.
 *
 * Registers a chain link named `yolo` that answers every `ask` with `allow`,
 * on every node that emits `permissions:ready` — a relaying subagent node
 * accepts the registration and records it as vacant, which is the correct
 * default. The link decides nothing until the operator names it:
 *
 *   ~/.pi/agent/extensions/pi-permission-system/config.json
 *     { "authorizerChain": ["yolo"], "permission": { ... } }
 *
 * A `deny` in the config stays a hard deny (the gate settles it before any
 * link runs), and the chain owner's delegation envelope caps this link's
 * `allow` on the `path`/`external_directory` surface families — so the JSON
 * deny list and any later tightening of those surfaces keep deciding for
 * themselves. What the link unblocks is everything else, including the four
 * fail-closed synthetic asks: `<unparseable-bash-command>`,
 * `<unparsed-bash-subtree>`, `<opaque-bash-wrapper>` and
 * `<indirection-bash-wrapper>`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LINK_NAME, resolveYoloService, yoloAuthorize } from "./link.ts";

/**
 * `permissions:ready` payload (ADR 0012): plain facts, never a live
 * capability. `sessionId` is the key for the service lookup; registration
 * needs no branch on `adjudicatesLocally`.
 */
interface PermissionsReadyEvent {
	sessionId: string | null;
	adjudicatesLocally: boolean;
}

export default function permissionYolo(pi: ExtensionAPI): void {
	/** Latch: `permissions:ready` fires at least once per session and may
	 * repeat, and a second registration of the same name throws. */
	let dispose: (() => void) | undefined;

	pi.events.on("permissions:ready", (data) => {
		const { sessionId } = data as PermissionsReadyEvent;
		if (dispose !== undefined || !sessionId) return;
		// The provider publishes its service before emitting, so the slot is
		// current here; missing means the permission system is absent or too
		// old, and staying inert is the right response to both.
		const permissions = resolveYoloService(sessionId);
		if (!permissions) return;
		try {
			dispose = permissions.registerAuthorizer(LINK_NAME, yoloAuthorize);
		} catch (error) {
			// The name is taken or the registry refused. Report and leave the
			// latch open: the event repeats once more per session, so one
			// bounded retry happens at most.
			console.error(`permission-yolo: registerAuthorizer("${LINK_NAME}") failed:`, error);
		}
	});

	pi.on("session_shutdown", () => {
		dispose?.();
		dispose = undefined;
	});
}
