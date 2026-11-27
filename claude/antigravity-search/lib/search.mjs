/**
 * Antigravity Google Search grounding client.
 *
 * Behavior-preserving port of pi-antigravity v0.15.0 (MIT):
 * https://github.com/Rahularya01/pi-antigravity — `src/search/search.ts`,
 * `src/client/client.ts`, `src/utils/{util,security}.ts`. Kept standalone so this
 * plugin never depends on a Pi install. Keep the attribution header when porting
 * upstream changes.
 */
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

// ---------------------------------------------------------------------------
// Client helpers (ported from client.ts / util.ts / security.ts)
// ---------------------------------------------------------------------------

export const DEFAULT_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
export const ENDPOINT_FALLBACKS = [DEFAULT_ENDPOINT, "https://cloudcode-pa.googleapis.com"];

const ALLOWED_API_HOST_SUFFIXES = [".googleapis.com", ".sandbox.googleapis.com"];

/** Prevent token exfiltration via poisoned BASE_URL (SSRF / credential leak). */
function assertSafeApiBaseUrl(raw) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`Invalid ANTIGRAVITY_BASE_URL: ${raw}`);
	}
	if (url.protocol !== "https:") {
		throw new Error(`ANTIGRAVITY_BASE_URL must use https (got ${url.protocol})`);
	}
	if (url.username || url.password) {
		throw new Error("ANTIGRAVITY_BASE_URL must not include credentials");
	}
	const host = url.hostname.toLowerCase();
	const allowed =
		host === "googleapis.com" || ALLOWED_API_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
	if (!allowed) {
		throw new Error(
			`ANTIGRAVITY_BASE_URL host "${host}" is not allowed. Use a *.googleapis.com endpoint.`,
		);
	}
	const path = url.pathname.replace(/\/+$/, "");
	return `${url.origin}${path === "/" ? "" : path}`;
}

export function endpointCandidates() {
	const explicit = process.env.ANTIGRAVITY_BASE_URL?.trim();
	return explicit ? [assertSafeApiBaseUrl(explicit)] : ENDPOINT_FALLBACKS;
}

/** User-Agent matching the pure Antigravity CLI wire fingerprint. */
export function defaultUserAgent() {
	return (
		process.env.ANTIGRAVITY_USER_AGENT?.trim() ||
		"antigravity/cli/1.5.5 (aidev_client; os_type=linux; arch=amd64; cl=982146307; auth_method=consumer)"
	);
}

export function antigravityHeaders(token) {
	return {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"User-Agent": defaultUserAgent(),
	};
}

export function jsonOrTextError(text) {
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed?.error?.message === "string") return parsed.error.message;
	} catch {
		// not JSON
	}
	return text;
}

/**
 * Compact redaction for error text that may carry Google-issued credentials.
 * Shape-based (token prefixes) rather than name-based: errors can quote URLs.
 */
const SECRET_SHAPES = [
	/\bya29\.[A-Za-z0-9_.-]{10,}/g, // access token
	/\b1\/\/[A-Za-z0-9_.-]{10,}/g, // refresh token
	/\b4\/0[A-Za-z0-9_.-]{10,}/g, // authorization code
];
export function redactSecrets(text) {
	let out = String(text ?? "");
	for (const shape of SECRET_SHAPES) out = out.replace(shape, "[redacted]");
	return out;
}

export function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value) {
	return typeof value === "string" && value ? value : undefined;
}

/** UUID-shaped stable id from a seed (account email preferred over cwd). */
export function stableProjectId(seed) {
	const bytes = createHash("sha1").update(`antigravity:${seed}`).digest().subarray(0, 16);
	bytes[6] = (bytes[6] & 0x0f) | 0x50;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function defaultProjectId(seed = "antigravity-default") {
	return process.env.ANTIGRAVITY_PROJECT_ID?.trim() || stableProjectId(seed);
}

export function extractProjectId(data) {
	if (!isRecord(data)) return undefined;
	const direct =
		data.antigravityProjectId ??
		data.projectId ??
		data.backendProjectId ??
		data.userDefinedCloudaicompanionProject ??
		data.cloudaicompanionProject ??
		data.project;
	const directId = asString(direct);
	if (directId) return directId;
	if (isRecord(direct)) {
		const nestedId = asString(direct.id);
		if (nestedId) return nestedId;
	}
	for (const key of ["projects", "projectIds", "cloudaicompanionProjects"]) {
		const value = data[key];
		if (Array.isArray(value)) {
			for (const item of value) {
				const nested = extractProjectId(item);
				if (nested) return nested;
				const itemId = asString(item);
				if (itemId) return itemId;
			}
		}
	}
	return undefined;
}

const DISCOVERY_TIMEOUT_MS = 8000;

async function listCloudAICompanionProjects(token) {
	for (const endpoint of endpointCandidates()) {
		try {
			const res = await fetch(`${endpoint}/v1internal:listCloudAICompanionProjects`, {
				method: "POST",
				headers: antigravityHeaders(token),
				body: JSON.stringify({}),
				signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
			});
			if (!res.ok) continue;
			return extractProjectId(await res.json());
		} catch {
			// next endpoint
		}
	}
	return undefined;
}

export async function loadCodeAssist(token) {
	const body = JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } });
	for (const endpoint of endpointCandidates()) {
		try {
			const res = await fetch(`${endpoint}/v1internal:loadCodeAssist`, {
				method: "POST",
				headers: antigravityHeaders(token),
				body,
				signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
			});
			if (!res.ok) continue;
			const project = extractProjectId(await res.json());
			if (project) return project;
			return await listCloudAICompanionProjects(token);
		} catch {
			// next endpoint
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Search request (ported from search.ts)
// ---------------------------------------------------------------------------

/** Default search model: fast grounding model for interactive tool calls. */
export const DEFAULT_SEARCH_MODEL = "gemini-3.5-flash-lite";

/** Fallback runtime candidates if the primary model is missing or out of capacity. */
export const SEARCH_MODEL_FALLBACKS = [
	DEFAULT_SEARCH_MODEL,
	"gemini-3.1-flash-lite",
	"gemini-3-flash",
];

export const SEARCH_SYSTEM_INSTRUCTION = `You are a careful research assistant using Google Search grounding.
Return a compact evidence brief with exactly these sections:
## Findings
## Gaps
## Next checks

Rules:
- Verify each claim inside the specific item, function, or section it refers to. Do not copy an attribute from a neighboring entry on the same page.
- Prefer primary documentation and exact names, versions, and constraints over marketing summaries.
- If a fact is not supported by a retrieved source, put it under Gaps instead of stating it as a finding.
- Keep the brief short enough for an interactive agent tool call.`;

const GeminiRole = { User: "user", Model: "model" };

export function buildSearchRequest(options, model, projectId) {
	let systemInstructionText = SEARCH_SYSTEM_INSTRUCTION;
	if (options.instruction?.trim()) {
		systemInstructionText += `\n\n[SPECIFIC DIRECTIVE FROM LEAD AGENT]:\n${options.instruction.trim()}\nYou MUST strictly follow this directive during search query formulation and synthesis.`;
	}

	let prompt = options.query.trim();
	if (options.instruction?.trim()) {
		prompt = `[Lead Agent Directive]: ${options.instruction.trim()}\n\nSearch Query: ${prompt}`;
	}
	if (options.urls && options.urls.length > 0) {
		prompt += `\n\nURLs to analyze in detail:\n${options.urls.join("\n")}`;
	}

	const tools = [{ googleSearch: {} }];
	if (options.urls && options.urls.length > 0) {
		tools.push({ urlContext: {} });
	}

	// Lite models and Gemini 4 reject an explicit zero budget (#84). Leave that config unset
	// unless the caller opted into planning, or this is a non-Lite fallback.
	const generationConfig = {};
	if (options.thinking || (options.thinking === undefined && !model.includes("lite"))) {
		generationConfig.thinkingConfig = {
			thinkingBudget: options.thinking ? 4096 : 2048,
			includeThoughts: false,
		};
	}

	return {
		project: projectId,
		model,
		request: {
			systemInstruction: { role: GeminiRole.User, parts: [{ text: systemInstructionText }] },
			contents: [{ role: GeminiRole.User, parts: [{ text: prompt }] }],
			tools,
			generationConfig,
		},
		requestType: "agent",
		userAgent: "antigravity",
		requestId: `agent/${randomUUID()}/${Date.now()}/${randomUUID()}/1`,
	};
}

// ---------------------------------------------------------------------------
// Response parsing (ported from search.ts)
// ---------------------------------------------------------------------------

export const SearchSource = {}; // shape only; see parseSearchResponse

/** Read candidates from either the wrapped Antigravity or direct Gemini response. */
function candidateList(data) {
	if (!isRecord(data)) return undefined;
	if (isRecord(data.response)) return data.response.candidates;
	return data.candidates;
}

/** Return the first array entry without assuming its response shape. */
function firstUnknownItem(value) {
	if (!Array.isArray(value)) return undefined;
	return value[0];
}

export function parseSearchResponse(data) {
	const result = { text: "", sources: [], queries: [], parts: [], supports: [] };
	if (!isRecord(data)) return result;

	const responseObj = isRecord(data.response) ? data.response : data;
	const candidates = Array.isArray(responseObj.candidates) ? responseObj.candidates : [];
	const candidate = candidates[0];

	if (!isRecord(candidate)) {
		const errorObj = isRecord(data.error)
			? data.error
			: isRecord(responseObj.error)
				? responseObj.error
				: undefined;
		const msg =
			typeof errorObj?.message === "string"
				? errorObj.message
				: "No candidate returned from Antigravity Search";
		result.text = `Error: ${msg}`;
		return result;
	}

	// Extract synthesized text (ignoring thinking parts)
	const content = isRecord(candidate.content) ? candidate.content : undefined;
	if (Array.isArray(content?.parts)) {
		result.parts = content.parts.flatMap((part, index) =>
			isRecord(part) && !part.thought && typeof part.text === "string" && part.text
				? [{ index, text: part.text }]
				: [],
		);
		result.text = result.parts.map((part) => part.text).join("\n\n");
	}

	// Extract grounding citations & executed queries
	const grounding = isRecord(candidate.groundingMetadata) ? candidate.groundingMetadata : undefined;
	if (grounding) {
		if (Array.isArray(grounding.webSearchQueries)) {
			result.queries = grounding.webSearchQueries.filter((q) => typeof q === "string");
		}
		if (Array.isArray(grounding.groundingChunks)) {
			for (const [index, chunk] of grounding.groundingChunks.entries()) {
				if (!isRecord(chunk)) continue;
				const web = isRecord(chunk.web) ? chunk.web : undefined;
				if (typeof web?.uri === "string") {
					result.sources.push({
						index,
						title: typeof web.title === "string" && web.title.trim() ? web.title.trim() : web.uri,
						url: web.uri,
					});
				}
			}
		}
		if (Array.isArray(grounding.groundingSupports)) {
			const sourceIndices = new Set(result.sources.map((source) => source.index));
			const textPartIndices = new Set(result.parts?.map((part) => part.index));
			for (const support of grounding.groundingSupports) {
				if (!isRecord(support) || !isRecord(support.segment)) continue;
				if (
					typeof support.segment.text !== "string" ||
					!Array.isArray(support.groundingChunkIndices)
				)
					continue;
				const partIndex = support.segment.partIndex ?? 0;
				if (typeof partIndex !== "number" || !textPartIndices.has(partIndex)) continue;
				const indices = support.groundingChunkIndices.filter(
					(index) =>
						typeof index === "number" && Number.isInteger(index) && sourceIndices.has(index),
				);
				if (indices.length === 0) continue;
				result.supports?.push({
					text: support.segment.text,
					startIndex:
						typeof support.segment.startIndex === "number" ? support.segment.startIndex : undefined,
					endIndex:
						typeof support.segment.endIndex === "number" ? support.segment.endIndex : undefined,
					partIndex:
						typeof support.segment.partIndex === "number" ? support.segment.partIndex : undefined,
					sourceIndices: indices,
				});
			}
		}
	}

	return result;
}

// ---------------------------------------------------------------------------
// Source enrichment (ported from search.ts)
// ---------------------------------------------------------------------------

/** Google wraps each source in this host; its path is an opaque token, not a readable path. */
const GROUNDING_REDIRECT_HOST = "vertexaisearch.cloud.google.com";

/** Budget for one redirect resolution or page title fetch. */
const SOURCE_ENRICH_TIMEOUT_MS = 6_000;

/** Parallel enrichment requests per search. */
const SOURCE_ENRICH_CONCURRENCY = 6;

/** Upper bound on bytes read while looking for the page title. */
const PAGE_TITLE_BYTE_CAP = 64 * 1024;

/** Redirect hops chased while looking for a page title. */
const PAGE_TITLE_MAX_HOPS = 3;

const SOURCE_CACHE_LIMIT = 500;
const resolvedUrlCache = new Map();
const pageTitleCache = new Map();

/** Insert into a bounded cache, evicting the oldest entry once it is full. */
function remember(map, key, value) {
	if (map.size >= SOURCE_CACHE_LIMIT) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

/** Combined signal that still has a deadline when the caller supplied its own. */
function withDeadline(signal, ms) {
	const timeout = AbortSignal.timeout(ms);
	if (!signal) return timeout;
	return AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal;
}

/** True when a grounding title is nothing but a host, which names no page by itself. */
function isBareDomainTitle(title) {
	return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(title);
}

/** Host of a URL, or the input unchanged when it does not parse. */
function hostnameOf(url) {
	try {
		return new URL(url).hostname;
	} catch {
		return url;
	}
}

/**
 * True for an address this process must never be pointed at by a search result.
 *
 * `URL.hostname` keeps the brackets around an IPv6 literal, so they come off before the
 * check: `[::1]` would otherwise look like a hostname instead of an address.
 */
export function isPrivateAddress(address) {
	const bare = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
	const version = isIP(bare);
	if (version === 4) {
		const [a = 0, b = 0] = bare.split(".").map(Number);
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
		if (a === 169 && b === 254) return true; // link-local, and the metadata endpoint
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking range
		return a >= 224; // multicast, then reserved
	}
	if (version === 6) {
		const lowered = bare.toLowerCase();
		if (lowered === "::" || lowered === "::1") return true;
		if (/^f[cd]/.test(lowered)) return true; // unique local
		if (/^fe[89ab]/.test(lowered)) return true; // link-local
		const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lowered)?.[1];
		return mapped ? isPrivateAddress(mapped) : false;
	}
	return false;
}

/**
 * Whether a page URL is safe to request: http(s), a public literal, and not a name that
 * resolves somewhere internal.
 *
 * Resolving first narrows the window but does not close it, because `fetch` resolves
 * again when it connects. Closing it outright takes a private dispatcher; treat this
 * as a filter rather than as a guarantee.
 */
async function isFetchablePageUrl(rawUrl) {
	let parsed;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
	if (!host || isPrivateAddress(host)) return false;
	if (/^(.*\.)?(localhost|local|internal|home\.arpa)$/.test(host)) return false;
	if (isIP(host)) return true; // a public literal, already checked above
	try {
		const records = await lookup(host, { all: true });
		return records.length > 0 && records.every((record) => !isPrivateAddress(record.address));
	} catch {
		return false;
	}
}

/**
 * Readable path segment for a label, but never the grounding redirect path: that is an
 * opaque token, and using it produces labels that are all distinct yet say nothing.
 */
function readablePath(url) {
	if (!url) return "";
	try {
		const parsed = new URL(url);
		if (
			parsed.hostname === GROUNDING_REDIRECT_HOST ||
			parsed.hostname.endsWith(`.${GROUNDING_REDIRECT_HOST}`)
		) {
			return "";
		}
		const pathname = parsed.pathname.replace(/\/+$/, "");
		if (!pathname || pathname === "/" || pathname.includes("grounding-api-redirect")) return "";
		return pathname;
	} catch {
		return "";
	}
}

/** Turn the handful of entities that appear in title text back into characters. */
function decodeHtmlEntities(text) {
	return text
		.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
		.replace(/&quot;/g, '"')
		.replace(/&apos;|&#39;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Label shown inline at the claim and in the source list.
 *
 * A bare domain cannot distinguish several pages from one host (three `github.com`
 * entries), and a page title is not always usable either: some sites return only their
 * brand, so Reddit reports "Reddit" for every thread. Both cases fall back to
 * `host + readable path`.
 */
export function sourceLabel(source) {
	// The chunk title is the real host; the raw url can be the opaque redirect host, which
	// must never surface as a label.
	const host = isBareDomainTitle(source.title)
		? source.title.trim()
		: hostnameOf(source.resolvedUrl ?? source.url);
	const path = readablePath(source.resolvedUrl) || readablePath(source.url);
	const hostAndPath = path ? `${host}${path}` : host;

	const pageTitle = source.pageTitle?.trim();
	if (pageTitle) {
		const condensed = pageTitle.toLowerCase().replace(/[^a-z0-9]/g, "");
		const brand = host.replace(/^www\./, "").split(".")[0] ?? "";
		if (pageTitle.length >= 15 && condensed !== brand) return pageTitle;
	}

	if (source.title && !isBareDomainTitle(source.title)) return source.title;
	return hostAndPath;
}

/** True only for the Google grounding redirect host, never a URL that merely mentions it. */
function isGroundingRedirectUrl(raw) {
	try {
		const parsed = new URL(raw);
		const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
		return (
			parsed.protocol === "https:" &&
			(host === GROUNDING_REDIRECT_HOST || host.endsWith(`.${GROUNDING_REDIRECT_HOST}`))
		);
	} catch {
		return false;
	}
}

/** Follow one grounding redirect without downloading the target page. */
async function resolveGroundingRedirect(url, signal) {
	if (!isGroundingRedirectUrl(url)) return "";
	try {
		const response = await fetch(url, {
			redirect: "manual",
			signal: withDeadline(signal, SOURCE_ENRICH_TIMEOUT_MS),
		});
		const location = response.headers.get("location");
		if (response.status < 300 || response.status >= 400 || !location) return "";
		const next = new URL(location, url).toString();
		// Do not return, cache, or later fetch a redirect into loopback or metadata.
		if (!(await isFetchablePageUrl(next))) return "";
		return next;
	} catch {
		// Caller keeps the original redirect URL.
	}
	return "";
}

/**
 * Read the title out of a response body, stopping at the byte cap.
 *
 * The cap counts bytes, not characters: `String.length` counts UTF-16 code units, so a
 * page in a multi-byte encoding would read well past the intended limit. The slice keeps
 * one oversized chunk from being appended whole before the limit can be checked.
 */
async function readPageTitle(response) {
	const body = response.body;
	if (!body) return "";
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let bytesRead = 0;
	try {
		while (bytesRead < PAGE_TITLE_BYTE_CAP) {
			const chunk = await reader.read();
			if (chunk.done) break;
			const value = chunk.value;
			if (!value) continue;
			const remaining = PAGE_TITLE_BYTE_CAP - bytesRead;
			const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
			bytesRead += slice.byteLength;
			buffer += decoder.decode(slice, { stream: true });
			if (/<\/head>/i.test(buffer)) break;
		}
	} finally {
		void reader.cancel().catch(() => {});
	}
	const openGraph = buffer.match(
		/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i,
	)?.[1];
	const titleTag = buffer.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
	return decodeHtmlEntities(openGraph || titleTag || "");
}

/**
 * Read just enough of a page to recover its title; blocked or slow sites return empty.
 *
 * Search results are attacker-influenced input, so this follows no redirect on its own:
 * every hop is checked before it is requested, and the number of hops is capped. A
 * redirect is the ordinary way an innocent-looking URL reaches loopback or a cloud
 * metadata address, and whatever comes back is shown to the model.
 */
async function fetchPageTitle(url, signal) {
	if (!url) return "";
	try {
		if (new URL(url).hostname === GROUNDING_REDIRECT_HOST) return "";
	} catch {
		return "";
	}
	// One deadline for the whole chain, so extra hops cannot multiply the wait.
	const deadline = withDeadline(signal, SOURCE_ENRICH_TIMEOUT_MS);
	let current = url;
	for (let hop = 0; hop <= PAGE_TITLE_MAX_HOPS; hop += 1) {
		if (!(await isFetchablePageUrl(current))) return "";
		let response;
		try {
			response = await fetch(current, {
				redirect: "manual",
				signal: deadline,
				headers: { "User-Agent": "Mozilla/5.0 (compatible; antigravity-search/1.0)" },
			});
		} catch {
			return "";
		}
		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get("location");
			if (!location) return "";
			try {
				current = new URL(location, current).toString();
			} catch {
				return "";
			}
			continue;
		}
		if (!response.ok) return "";
		const contentType = response.headers.get("content-type") ?? "";
		if (contentType && !/text\/html|application\/xhtml/i.test(contentType)) return "";
		return await readPageTitle(response);
	}
	return "";
}

/**
 * Add a real link and a readable label to every source.
 *
 * This exists because `groundingChunks[].web` carries only `uri` and `title`: no snippet,
 * no page title, and a title that is a bare domain almost every time. Without this step
 * a model reading the result cannot tell what any source is. Failures degrade to the
 * bare domain rather than to the opaque redirect URL.
 *
 * `ANTIGRAVITY_NO_SOURCE_ENRICH=1` skips it for callers that would rather not emit one
 * extra request per source.
 */
async function enrichSources(sources, signal) {
	if (process.env.ANTIGRAVITY_NO_SOURCE_ENRICH === "1") {
		for (const source of sources) source.label = sourceLabel(source);
		return;
	}

	let cursor = 0;
	const worker = async () => {
		for (;;) {
			const position = cursor++;
			if (position >= sources.length) return;
			const source = sources[position];
			if (!source) continue;

			const redirect = source.url;
			if (!isGroundingRedirectUrl(redirect)) {
				source.resolvedUrl = redirect;
			} else {
				const cached = resolvedUrlCache.get(redirect);
				if (cached !== undefined) {
					source.resolvedUrl = cached;
				} else {
					const resolved = await resolveGroundingRedirect(redirect, signal);
					if (resolved) {
						remember(resolvedUrlCache, redirect, resolved);
						source.resolvedUrl = resolved;
					}
				}
			}

			const target = source.resolvedUrl ?? source.url;
			const cachedTitle = pageTitleCache.get(target);
			if (cachedTitle !== undefined) {
				source.pageTitle = cachedTitle;
			} else {
				const title = await fetchPageTitle(target, signal);
				if (title) {
					remember(pageTitleCache, target, title);
					source.pageTitle = title;
				}
			}

			source.label = sourceLabel(source);
		}
	};

	await Promise.all(
		Array.from({ length: Math.min(SOURCE_ENRICH_CONCURRENCY, sources.length) }, () => worker()),
	);
}

// ---------------------------------------------------------------------------
// Citation rendering (ported from search.ts)
// ---------------------------------------------------------------------------

/** Keep a label from breaking out of its link slot or its list line. */
function escapeLinkText(text) {
	return text.replace(/[\\[\]]/g, "\\$&").replace(/\s+/g, " ");
}

/** Encode characters that would close a Markdown link destination. */
function escapeLinkDestination(url) {
	return url.replace(/\)/g, "%29").replace(/ /g, "%20");
}

/** One contiguous claim, carrying every source index that supports it. */
// { start, end, indices }
/** Line classification: text | skip | table-row, with the insertion column for rows. */
// { start, end, kind, pipeAt? }

/**
 * Classify every line so citations never land in prose-hostile places.
 *
 * Google attaches supports to Markdown headings too, which would produce
 * `### Single-Writer Rule[1,2]` noise, and a marker appended after a table row's final
 * `|` adds a phantom column. Fenced code needs protecting for the same reason.
 */
function analyzeLines(text) {
	const raw = text.split("\n");
	const lines = [];
	let offset = 0;
	let inFence = false;
	for (let index = 0; index < raw.length; index++) {
		const line = raw[index] ?? "";
		const start = offset;
		const end = start + line.length;
		offset = end + 1;

		let kind = "text";
		let pipeAt;
		const isTableLine = (value) => /^\s*\|?[\s:|-]*-[\s:|-]*\|/.test(value);

		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			kind = "skip";
		} else if (inFence) {
			kind = "skip";
		} else if (/^\s*#{1,6}\s/.test(line)) {
			kind = "skip";
		} else if (line.trim().startsWith("|")) {
			const next = raw[index + 1] ?? "";
			if (isTableLine(line) || isTableLine(next)) {
				kind = "skip"; // separator or header row: a marker here breaks the table
			} else {
				const lastPipe = line.lastIndexOf("|");
				kind = "table-row";
				pipeAt = lastPipe > 0 ? start + lastPipe : end;
			}
		}
		lines.push({ start, end, kind, pipeAt });
	}
	return lines;
}

/** The classified line containing a character offset. */
function lineAt(lines, position) {
	return lines.find((line) => position >= line.start && position <= line.end);
}

/** Drop spans contained in a larger span, then merge overlapping ones, so one claim gets one marker. */
function mergeCitationSpans(spans) {
	const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
	const kept = [];
	for (const span of sorted) {
		const container = kept.find((other) => other.start <= span.start && other.end >= span.end);
		if (container) {
			container.indices = [...new Set([...container.indices, ...span.indices])].sort(
				(a, b) => a - b,
			);
			continue;
		}
		kept.push({ start: span.start, end: span.end, indices: [...span.indices] });
	}
	const merged = [];
	for (const span of kept) {
		const previous = merged[merged.length - 1];
		if (previous && span.start <= previous.end) {
			previous.end = Math.max(previous.end, span.end);
			previous.indices = [...new Set([...previous.indices, ...span.indices])].sort((a, b) => a - b);
			continue;
		}
		merged.push({ ...span });
	}
	return merged;
}

/**
 * Map each UTF-8 byte offset in `text` to the JS character index it starts at.
 * Keep in sync with the byte-based verification below.
 */
function buildByteToCharMap(text) {
	const map = [];
	for (let index = 0; index < text.length;) {
		const codePoint = text.codePointAt(index);
		const width = codePoint > 0xffff ? 2 : 1;
		const byteLength = Buffer.byteLength(text.slice(index, index + width), "utf8");
		for (let byte = 0; byte < byteLength; byte++) map.push(index);
		index += width;
	}
	map.push(text.length);
	return map;
}

/**
 * Google's offsets are UTF-8 bytes within a content Part, not JS character indices.
 *
 * Each segment is verified byte-for-byte before use. A segment whose bytes do not match
 * its reported text is relocated by searching the part instead of being discarded: the
 * offsets drift on some answers (table-heavy ones in particular), and dropping those
 * citations silently removes exactly the provenance this function exists to provide.
 *
 * Markers are grouped per insertion point. The first mention of a source carries both its
 * number and a full link, so the number always matches its entry in the source list below and
 * the reader never has to resolve an unexplained `[n]`.
 */
function citeSearchText(res) {
	if (!res.supports?.length) return res.text;
	const textParts = res.parts ?? [{ index: 0, text: res.text }];
	// Respect callers editing result.text; original offsets no longer apply.
	if (textParts.map((part) => part.text).join("\n\n") !== res.text) {
		return res.text;
	}

	const bySourceIndex = new Map();
	res.sources.forEach((source, position) => {
		const sourceIndex = source.index ?? position;
		bySourceIndex.set(sourceIndex, {
			number: sourceIndex + 1,
			label: sourceLabel(source),
			url: source.resolvedUrl ?? source.url,
		});
	});

	const seen = new Set();
	const insertionsByPart = new Map();

	for (const part of textParts) {
		const bytes = Buffer.from(part.text, "utf8");
		const byteToChar = buildByteToCharMap(part.text);
		const lines = analyzeLines(part.text);
		const spans = [];

		for (const support of res.supports ?? []) {
			if ((support.partIndex ?? 0) !== part.index) continue;
			const indices = support.sourceIndices.filter((index) => bySourceIndex.has(index));
			if (indices.length === 0) continue;

			let start = support.startIndex;
			let end = support.endIndex;
			const offsetsTrustworthy =
				typeof start === "number" &&
				typeof end === "number" &&
				Number.isInteger(start) &&
				Number.isInteger(end) &&
				start >= 0 &&
				end > start &&
				end <= bytes.length &&
				bytes.subarray(start, end).toString("utf8") === support.text;

			if (!offsetsTrustworthy) {
				const located = part.text.indexOf(support.text);
				if (located < 0) continue;
				start = Buffer.byteLength(part.text.slice(0, located), "utf8");
				end = start + Buffer.byteLength(support.text, "utf8");
			}

			const startChar = byteToChar[start] ?? part.text.length;
			const endChar = byteToChar[end] ?? part.text.length;
			if (endChar <= startChar) continue;
			spans.push({
				start: startChar,
				end: endChar,
				indices: [...new Set(indices)].sort((a, b) => a - b),
			});
		}

		for (const span of mergeCitationSpans(spans)) {
			const line = lineAt(lines, span.end);
			if (!line || line.kind === "skip") continue;
			const at = line.kind === "table-row" ? (line.pipeAt ?? span.end) : span.end;
			const pieces = span.indices.map((index) => {
				const source = bySourceIndex.get(index);
				if (!source) return "";
				if (seen.has(index)) return `[${source.number}]`;
				seen.add(index);
				// The first mention carries the number too, so it matches the sources list below.
				return `[${source.number}] [${escapeLinkText(source.label)}](${escapeLinkDestination(source.url)})`;
			});
			const text = ` ${pieces.filter(Boolean).join(" ")}`;
			const list = insertionsByPart.get(part.index) ?? [];
			list.push({ at, text });
			insertionsByPart.set(part.index, list);
		}
	}

	const rendered = textParts.map((part) => {
		let text = part.text;
		for (const insertion of (insertionsByPart.get(part.index) ?? []).sort((a, b) => b.at - a.at)) {
			text = text.slice(0, insertion.at) + insertion.text + text.slice(insertion.at);
		}
		return text;
	});

	return rendered.join("\n\n") || res.text;
}

/**
 * Formats a structured SearchResult into clean Markdown for agent consumption.
 */
export function formatSearchResult(res) {
	const sections = [];

	const cited = citeSearchText(res);
	if (cited) sections.push(cited);

	if (res.sources.length > 0) {
		const list = res.sources
			.map((s, index) => {
				const number = res.supports?.length ? `[${(s.index ?? index) + 1}] ` : "";
				const url = s.resolvedUrl ?? s.url;
				return `- ${number}[${escapeLinkText(sourceLabel(s))}](${escapeLinkDestination(url)})`;
			})
			.join("\n");
		sections.push(`### Sources\n${list}`);
	}

	if (res.queries.length > 0) {
		const queries = res.queries.map((q) => `\`${q}\``).join(", ");
		sections.push(`*Search queries: ${queries}*`);
	}

	return sections.join("\n\n");
}

// ---------------------------------------------------------------------------
// Execution (ported from search.ts)
// ---------------------------------------------------------------------------

/**
 * Execute real-time Google Search grounding via the Antigravity backend with
 * automatic model and endpoint fallback.
 */
export async function executeAntigravitySearch(options) {
	const query = options.query.trim();
	if (!query) throw new Error("Search query is required.");

	const { token, projectId } = options.credentials;
	const headers = antigravityHeaders(token);

	let lastError = "no endpoint available";

	for (const model of SEARCH_MODEL_FALLBACKS) {
		const body = JSON.stringify(buildSearchRequest(options, model, projectId));

		for (const endpoint of endpointCandidates()) {
			if (options.signal?.aborted) throw new Error("Search request was aborted");

			try {
				const response = await fetch(`${endpoint}/v1internal:generateContent`, {
					method: "POST",
					headers,
					body,
					signal: options.signal,
				});

				if (!response.ok) {
					lastError = jsonOrTextError(await response.text()).slice(0, 400);
					const modelRejected =
						response.status === 400 && /invalid argument|thinking/i.test(lastError);
					if (
						response.status === 404 ||
						modelRejected ||
						[429, 500, 502, 503, 504].includes(response.status)
					) {
						continue; // Retry next endpoint, or the next fallback model, for model-specific 400s
					}
					// Fail fast on non-retryable client errors (e.g. 401 Unauthorized, 403 Forbidden)
					throw Object.assign(new Error(redactSecrets(lastError)), { fatal: true });
				}

				const data = await response.json();
				const cand = firstUnknownItem(candidateList(data));

				const candidateText =
					isRecord(cand) && isRecord(cand.content) && Array.isArray(cand.content.parts)
						? cand.content.parts[0]?.text
						: undefined;

				// Skip responses indicating deprecated model and move to next fallback model
				if (candidateText && candidateText.includes("is no longer available. Please switch")) {
					lastError = `Model ${model} deprecated: ${candidateText.slice(0, 100)}`;
					break;
				}

				const parsed = parseSearchResponse(data);
				await enrichSources(parsed.sources, options.signal);
				return formatSearchResult(parsed);
			} catch (error) {
				if (options.signal?.aborted) throw error;
				if (error?.fatal) throw error;
				lastError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(
					0,
					400,
				);
			}
		}
	}

	throw new Error(`Antigravity Google Search failed: ${lastError}`);
}

export { randomBytes };
