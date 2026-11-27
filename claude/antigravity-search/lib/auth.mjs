/**
 * Standalone Antigravity OAuth for the antigravity-search plugin.
 *
 * Behavior-preserving port of pi-antigravity v0.15.0 (MIT):
 * https://github.com/Rahularya01/pi-antigravity — `src/auth/{oauth,accounts}.ts`.
 * Single-account, own token store; never reads Pi's auth files.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { defaultProjectId, loadCodeAssist, redactSecrets } from "./search.mjs";

export const REDIRECT_URI = "http://localhost:51121/oauth-callback";
export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const OAUTH_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_SKEW_MS = 5 * 60 * 1000;
export const SCOPES = [
	"https://www.googleapis.com/auth/aicode",
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
];

/**
 * Default OAuth client is Google's public Antigravity desktop client (not a private
 * app secret; the same constants the public Antigravity CLI ships). Encoded so the
 * literal never sits in plaintext. Prefer the env overrides when you manage your own
 * OAuth app.
 */
const CLIENT_ID =
	process.env.ANTIGRAVITY_SEARCH_CLIENT_ID?.trim() ||
	atob(
		"MTA3MTAwNjA2MDU5MS10bWhzc2luMmgyMWxjcmUyMzV2dG9sb2poNGc0MDNlc" +
			"C5hcHBzLmdvb2dsZXVzZXJjb250ZW50LmNvbQ==",
	);
const CLIENT_SECRET =
	process.env.ANTIGRAVITY_SEARCH_CLIENT_SECRET?.trim() ||
	atob("R09DU1BYLUs1OEZXUjQ" + "4NkxkTEoxbUxCOHNYQzR6NnFEQWY=");

// ---------------------------------------------------------------------------
// Credential store: one account, machine-local, never tracked by dotfiles.
// ---------------------------------------------------------------------------

/** Where credentials live; `ANTIGRAVITY_SEARCH_AUTH_FILE` overrides. */
export function authFilePath() {
	const override = process.env.ANTIGRAVITY_SEARCH_AUTH_FILE?.trim();
	if (override) return override;
	const stateHome = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
	return join(stateHome, "antigravity-search", "auth.json");
}

function readJsonObject(path) {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

function writePrivateJson(path, value) {
	mkdirSync(join(path, ".."), { recursive: true });
	const tempPath = `${path}.${process.pid}.tmp`;
	writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	chmodSync(tempPath, 0o600);
	renameSync(tempPath, path);
	chmodSync(path, 0o600);
}

/** Stored credentials: { access, refresh, expires, projectId, email } (+ refreshToken seen at last save). */
export function loadCredentials() {
	const parsed = readJsonObject(authFilePath());
	if (!parsed || parsed.version !== 1 || !parsed.account) return undefined;
	const account = parsed.account;
	if (typeof account.refresh !== "string" || !account.refresh) return undefined;
	return {
		access: typeof account.access === "string" ? account.access : "",
		refresh: account.refresh,
		expires: typeof account.expires === "number" ? account.expires : 0,
		projectId: typeof account.projectId === "string" ? account.projectId : undefined,
		email: typeof account.email === "string" ? account.email : undefined,
	};
}

export function saveCredentials(credentials) {
	writePrivateJson(authFilePath(), {
		version: 1,
		savedAt: Date.now(),
		account: credentials,
	});
}

export function clearCredentials() {
	const path = authFilePath();
	if (existsSync(path)) writePrivateJson(path, { version: 1, savedAt: Date.now(), account: null });
}

// ---------------------------------------------------------------------------
// Token refresh
// ---------------------------------------------------------------------------

function sanitizeOAuthProviderError(text) {
	const redacted = redactSecrets(text).trim();
	try {
		const parsed = JSON.parse(redacted);
		const parts = [parsed?.error, parsed?.error_description].filter(
			(part) => typeof part === "string" && part.length > 0,
		);
		if (parts.length) return parts.join(": ").slice(0, 300);
	} catch {
		// not JSON
	}
	return redacted.slice(0, 300) || "unknown OAuth provider error";
}

/**
 * Refresh the access token when it is inside the refresh window (or force with
 * `force = true`). Returns fresh credentials, persisted. Throws with a re-login
 * hint when Google rejects the refresh token.
 */
export async function ensureFreshCredentials(credentials, { force = false } = {}) {
	if (!force && credentials.expires > Date.now() + REFRESH_SKEW_MS) return credentials;

	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			refresh_token: credentials.refresh,
			grant_type: "refresh_token",
		}).toString(),
	});
	if (!response.ok) {
		const detail = sanitizeOAuthProviderError(await response.text());
		const hint = /invalid_grant/i.test(detail)
			? " Sign in again: node <plugin>/scripts/login.mjs"
			: "";
		throw new Error(`Antigravity token refresh failed: ${detail}.${hint}`);
	}
	const data = await response.json();
	// Every refresh mints a brand-new access token; the project id is set at login and
	// does not change token to token, so no discovery round-trip here.
	const fresh = {
		...credentials,
		refresh: data.refresh_token || credentials.refresh,
		access: data.access_token,
		expires: Date.now() + data.expires_in * 1000 - REFRESH_SKEW_MS,
	};
	saveCredentials(fresh);
	return fresh;
}

/** Fresh credentials for a search call, or null when nothing is stored. */
export async function credentialsForSearch() {
	const stored = loadCredentials();
	if (!stored) return null;
	return ensureFreshCredentials(stored);
}

// ---------------------------------------------------------------------------
// Login flow: browser + PKCE + local callback, with pasted-URL fallback
// ---------------------------------------------------------------------------

function base64Url(buffer) {
	return buffer.toString("base64url");
}

function generatePKCE() {
	const verifier = base64Url(randomBytes(32));
	const challenge = base64Url(createHash("sha256").update(verifier).digest());
	return { verifier, challenge };
}

async function getUserEmail(token) {
	try {
		const res = await fetch("https://www.googleapis.com/oauth2/v1/userinfo?alt=json", {
			headers: { Authorization: `Bearer ${token}` },
		});
		if (!res.ok) return undefined;
		const data = await res.json();
		return data.email;
	} catch {
		return undefined;
	}
}

function closeServerGracefully(server) {
	if (typeof server.closeAllConnections === "function") server.closeAllConnections();
	server.close();
}

// Only loopback binds are allowed so OAuth codes cannot be stolen off-machine.
function resolveCallbackHost() {
	const host = (process.env.ANTIGRAVITY_SEARCH_CALLBACK_HOST || "127.0.0.1").trim().toLowerCase();
	if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
		throw new Error(
			`Unsafe ANTIGRAVITY_SEARCH_CALLBACK_HOST="${host}". Only loopback hosts are allowed: 127.0.0.1, ::1, localhost.`,
		);
	}
	return host === "localhost" ? "127.0.0.1" : host;
}

function startCallbackServer(expectedState) {
	return new Promise((resolve, reject) => {
		let settled = false;
		let timeout;
		let resolveCode;
		let rejectCode;
		const codePromise = new Promise((res, rej) => {
			resolveCode = res;
			rejectCode = rej;
		});

		const finish = (fn) => {
			if (settled) return;
			settled = true;
			if (timeout) clearTimeout(timeout);
			fn();
		};

		const server = createServer((req, res) => {
			const respond = (status, body) => {
				res.writeHead(status, {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
					"Content-Security-Policy":
						"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
					"Referrer-Policy": "no-referrer",
				});
				res.end(body);
			};
			if (req.method !== "GET") {
				respond(405, "Method Not Allowed");
				return;
			}
			const url = new URL(req.url ?? "/", `http://127.0.0.1`);
			if (url.pathname !== "/oauth-callback") {
				respond(404, "Not Found");
				return;
			}
			const error = url.searchParams.get("error");
			if (error) {
				respond(400, "<h1>Sign-in failed</h1><p>Close this window and retry login.</p>");
				finish(() => rejectCode(new Error(`OAuth error from browser: ${error.slice(0, 200)}`)));
				return;
			}
			const code = url.searchParams.get("code");
			const state = url.searchParams.get("state");
			if (!code || !state) {
				respond(400, "<h1>Missing code or state</h1><p>Retry login.</p>");
				finish(() => rejectCode(new Error("OAuth callback missing 'code' or 'state'")));
				return;
			}
			if (state !== expectedState) {
				respond(400, "<h1>State mismatch</h1><p>Retry login.</p>");
				finish(() => rejectCode(new Error("OAuth state mismatch")));
				return;
			}
			respond(
				200,
				"<h1>Sign-in complete</h1><p>You can close this window and return to the terminal.</p>",
			);
			finish(() => resolveCode({ code, state }));
		});

		server.on("error", (err) => {
			if (err.code === "EADDRINUSE") {
				reject(
					new Error("Port 51121 is already in use by another process. Close it and retry login."),
				);
			} else {
				reject(err);
			}
		});

		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			closeServerGracefully(server);
		};
		const cleanup = () => {
			finish(() => rejectCode(new Error("OAuth callback cancelled")));
			close();
		};

		server.listen(51121, resolveCallbackHost(), () => {
			timeout = setTimeout(() => {
				finish(() => rejectCode(new Error("OAuth callback timed out waiting for browser login")));
				close();
			}, OAUTH_CALLBACK_TIMEOUT_MS);
			resolve({ server, waitForCode: () => codePromise, cleanup });
		});
	});
}

/** Parse a pasted callback URL (headless browser that cannot reach localhost:51121). */
export function parsePastedCallback(raw, expectedState) {
	const text = (raw ?? "").trim();
	if (!text) {
		throw new Error(
			"No callback pasted. Paste the full URL from your browser's address bar (http://localhost:51121/oauth-callback?…).",
		);
	}
	let url;
	try {
		url = new URL(text);
	} catch {
		// Bare query string: "state=…&code=…" or "?state=…&code=…"
		const qs = text.startsWith("?") ? text.slice(1) : text;
		url = new URL(`http://localhost:51121/oauth-callback?${qs}`);
	}
	const error = url.searchParams.get("error");
	if (error) throw new Error(`OAuth error from browser: ${error.slice(0, 200)}`);
	const code = url.searchParams.get("code");
	const state = url.searchParams.get("state");
	if (!code || !state) {
		throw new Error(
			"Pasted text is missing 'code' or 'state'. Paste the FULL callback URL from your browser's address bar (http://localhost:51121/oauth-callback?…).",
		);
	}
	if (state !== expectedState) {
		throw new Error(
			"State mismatch: that callback is from a different sign-in. Re-run login, sign in again, and paste the new URL.",
		);
	}
	return { code, state };
}

function openBrowser(url) {
	const candidates =
		process.platform === "darwin"
			? [["open", [url]]]
			: process.platform === "win32"
				? [["cmd", ["/c", "start", "", url]]]
				: [["xdg-open", [url]]];
	for (const [command, args] of candidates) {
		try {
			const child = spawn(command, args, { detached: true, stdio: "ignore" });
			child.on("error", () => {});
			child.unref();
			return true;
		} catch {
			// try the next opener
		}
	}
	return false;
}

/**
 * Run the interactive login and store the credentials.
 *
 * mode "browser" (default): open the browser and capture the local callback on
 * port 51121. mode "paste": no local server — print the sign-in URL and read the
 * callback URL the user pastes, for a headless machine whose browser cannot
 * reach localhost:51121.
 */
export async function loginAntigravity({ onAuthUrl, mode = "browser" } = {}) {
	const { verifier, challenge } = generatePKCE();
	// State must be independent of the PKCE verifier so a leaked callback URL
	// cannot also disclose the code_verifier needed to mint tokens.
	const state = base64Url(randomBytes(32));

	const authParams = new URLSearchParams({
		client_id: CLIENT_ID,
		response_type: "code",
		redirect_uri: REDIRECT_URI,
		scope: SCOPES.join(" "),
		code_challenge: challenge,
		code_challenge_method: "S256",
		state,
		access_type: "offline",
		prompt: "consent",
	});
	const authUrl = `${AUTH_URL}?${authParams.toString()}`;
	onAuthUrl?.(authUrl);

	if (mode === "paste") {
		console.log("Open this URL to sign in, then paste the full callback URL it lands on:");
		console.log(authUrl);
		const { code, state: returnedState } = await readPastedCallback(state);
		if (returnedState !== state) throw new Error("OAuth state mismatch");
		return exchangeAndStore(code, verifier);
	}

	const { waitForCode, cleanup } = await startCallbackServer(state);
	try {
		if (!openBrowser(authUrl)) {
			console.log("Could not open a browser automatically. Open this URL to sign in:");
			console.log(authUrl);
		}
		const { code, state: returnedState } = await waitForCode();
		if (returnedState !== state) throw new Error("OAuth state mismatch");
		return await exchangeAndStore(code, verifier);
	} finally {
		cleanup();
	}
}

async function readPastedCallback(expectedState) {
	const readline = await import("node:readline/promises");
	const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
	try {
		for (;;) {
			const text = await rl.question("> ");
			try {
				return parsePastedCallback(text, expectedState);
			} catch (err) {
				console.error(
					`Invalid callback (${err instanceof Error ? err.message : String(err)}). Please paste the full URL:`,
				);
			}
		}
	} finally {
		rl.close();
	}
}

async function exchangeAndStore(code, verifier) {
	const tokenResponse = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			code,
			grant_type: "authorization_code",
			redirect_uri: REDIRECT_URI,
			code_verifier: verifier,
		}).toString(),
	});
	if (!tokenResponse.ok) {
		throw new Error(
			`Token exchange failed: ${sanitizeOAuthProviderError(await tokenResponse.text())}`,
		);
	}
	const tokenData = await tokenResponse.json();
	if (!tokenData.refresh_token) {
		throw new Error("No refresh token received. Re-run login and allow offline access.");
	}

	const [email, discoveredProject] = await Promise.all([
		getUserEmail(tokenData.access_token),
		loadCodeAssist(tokenData.access_token),
	]);
	const credentials = {
		refresh: tokenData.refresh_token,
		access: tokenData.access_token,
		expires: Date.now() + tokenData.expires_in * 1000 - REFRESH_SKEW_MS,
		projectId: discoveredProject || defaultProjectId(email || "antigravity-default"),
		email,
	};
	saveCredentials(credentials);
	return credentials;
}
