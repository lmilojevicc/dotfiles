#!/usr/bin/env node
/**
 * Interactive login for the antigravity-search plugin.
 *
 *   node scripts/login.mjs            sign in (browser + local callback)
 *   node scripts/login.mjs --paste    sign in on a headless machine (paste the callback URL)
 *   node scripts/login.mjs --status   show the stored account without secrets
 *   node scripts/login.mjs --logout   delete the stored account
 */
import {
	clearCredentials,
	credentialsForSearch,
	loadCredentials,
	loginAntigravity,
} from "../lib/auth.mjs";

const mode = process.argv[2] ?? "";

if (mode === "--status" || mode === "status") {
	const stored = loadCredentials();
	if (!stored) {
		console.log("Not signed in. Run: node scripts/login.mjs");
		process.exit(1);
	}
	const mins = Math.round((stored.expires - Date.now()) / 60_000);
	console.log(`Signed in as: ${stored.email ?? "(unknown email)"}`);
	console.log(`Project:      ${stored.projectId ?? "(discovery pending)"}`);
	console.log(
		`Access token: ${mins > 0 ? `fresh for ~${mins} min` : "stale — refreshes on next search"}`,
	);
	console.log(`Store:        ${process.env.ANTIGRAVITY_SEARCH_AUTH_FILE || "(default state dir)"}`);
	process.exit(0);
}

if (mode === "--logout" || mode === "logout") {
	clearCredentials();
	console.log("Stored antigravity-search credentials removed.");
	process.exit(0);
}

if (mode && mode !== "--paste") {
	console.error(`Unknown argument: ${mode}`);
	console.error("Usage: node scripts/login.mjs [--paste|--status|--logout]");
	process.exit(2);
}

try {
	const credentials = await loginAntigravity({
		mode: mode === "--paste" ? "paste" : "browser",
		onAuthUrl: () => {},
	});
	console.log(`Signed in as ${credentials.email ?? "(unknown email)"}.`);
	console.log(
		`Project: ${credentials.projectId ?? "(none discovered — fallback id will be used)"}`,
	);
	await credentialsForSearch(); // verify the store round-trips a fresh token
	console.log("Credentials stored. google_search is ready in Claude Code.");
} catch (error) {
	console.error(`Login failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
