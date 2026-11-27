#!/usr/bin/env node
/**
 * MCP stdio server exposing the `google_search` tool (Antigravity grounding).
 *
 * Minimal JSON-RPC-over-stdio implementation: only `initialize`, `ping`,
 * `tools/list`, and `tools/call` are handled. stdout carries protocol messages
 * only — every diagnostic goes to stderr.
 */
import { credentialsForSearch } from "./lib/auth.mjs";
import { executeAntigravitySearch, redactSecrets } from "./lib/search.mjs";

const SERVER_INFO = { name: "antigravity-search", version: "1.0.0" };
const LOGIN_HINT =
	"No Antigravity credentials for antigravity-search. Run its login script once " +
	"(see the antigravity-search README, or /antigravity-search:login in Claude Code).";

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
	send({ jsonrpc: "2.0", id, result: value });
}

// Protocol error, not a tool failure: reported to the client via JSON-RPC error.
function protocolError(id, code, message) {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

const TOOL_SCHEMA = {
	type: "object",
	properties: {
		query: { type: "string", description: "Search query or question." },
		instruction: {
			type: "string",
			description:
				"Specific directive or focus from the lead agent (e.g. 'focus on GitHub issues and benchmarks', 'ignore marketing announcements').",
		},
		urls: {
			type: "array",
			items: { type: "string" },
			description: "Optional specific URLs to fetch and analyze alongside the search.",
		},
		thinking: {
			type: "boolean",
			description: "Enable deeper thinking for complex analysis (default: false).",
		},
	},
	required: ["query"],
};

const TOOLS = [
	{
		name: "google_search",
		description:
			"Search the web using Google Search via Antigravity Grounding. Returns a compact evidence brief with source citations. Use this whenever current, real-time information or web research is needed.",
		inputSchema: TOOL_SCHEMA,
	},
];

async function callTool(params, signal) {
	if (params.name !== "google_search") {
		return { content: [{ type: "text", text: `Unknown tool: ${params.name}` }], isError: true };
	}
	const query = typeof params.arguments?.query === "string" ? params.arguments.query : "";
	if (!query.trim()) {
		return { content: [{ type: "text", text: "Search query is required." }], isError: true };
	}
	const credentials = await credentialsForSearch();
	if (!credentials) {
		return { content: [{ type: "text", text: LOGIN_HINT }], isError: true };
	}
	// The store keeps OAuth fields (access/refresh/expires); the wire call wants the bearer token.
	const text = await executeAntigravitySearch({
		credentials: { token: credentials.access, projectId: credentials.projectId },
		query,
		instruction:
			typeof params.arguments?.instruction === "string" ? params.arguments.instruction : undefined,
		urls: Array.isArray(params.arguments?.urls)
			? params.arguments.urls.filter((url) => typeof url === "string")
			: undefined,
		thinking:
			typeof params.arguments?.thinking === "boolean" ? params.arguments.thinking : undefined,
		signal,
	});
	return { content: [{ type: "text", text }] };
}

async function main() {
	let buffer = "";
	const pending = new Set();
	const track = (promise) => {
		pending.add(promise);
		promise.finally(() => pending.delete(promise));
	};
	const drainAndExit = () => {
		// Let in-flight tool calls answer before the process goes away (bounded,
		// so a hung search cannot block shutdown).
		const cap = new Promise((resolve) => setTimeout(resolve, 5_000));
		Promise.race([Promise.allSettled(pending), cap]).then(() => process.exit(0));
	};
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		buffer += chunk;
		let newline;
		while ((newline = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (line.trim()) track(handleMessage(line));
		}
	});
	process.stdin.on("end", drainAndExit);
	process.on("SIGTERM", drainAndExit);
	process.on("SIGINT", drainAndExit);
}

async function handleMessage(line) {
	let message;
	try {
		message = JSON.parse(line);
	} catch (error) {
		process.stderr.write(`antigravity-search: dropping malformed message: ${String(error)}\n`);
		return;
	}
	if (message.jsonrpc !== "2.0" || typeof message.id !== "number") {
		// A notification (no id) or a foreign envelope: nothing to answer.
		if (message.method === "notifications/initialized") return;
		return;
	}

	switch (message.method) {
		case "initialize":
			result(message.id, {
				protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: SERVER_INFO,
			});
			return;
		case "ping":
			result(message.id, {});
			return;
		case "tools/list":
			result(message.id, { tools: TOOLS });
			return;
		case "tools/call": {
			try {
				result(message.id, await callTool(message.params ?? {}, AbortSignal.timeout(120_000)));
			} catch (error) {
				const text = redactSecrets(error instanceof Error ? error.message : String(error));
				process.stderr.write(`antigravity-search: ${text}\n`);
				result(message.id, { content: [{ type: "text", text }], isError: true });
			}
			return;
		}
		default:
			protocolError(message.id, -32601, `Method not found: ${String(message.method)}`);
	}
}

main().catch((error) => {
	process.stderr.write(`antigravity-search: fatal: ${error}\n`);
	process.exit(1);
});
