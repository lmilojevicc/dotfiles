// Scripted OpenAI-compatible mock for the opencode-orchestrator-instructions e2e.
// Never reaches a real model. Records every request body to $REQS_DIR/N.json so a
// test can inspect exactly what the model saw.
import { mkdirSync, writeFileSync } from "node:fs";

const dir = process.env.REQS_DIR ?? "reqs";
mkdirSync(dir, { recursive: true });
let n = 0;

function textOf(message: any): string {
	if (typeof message?.content === "string") return message.content;
	if (Array.isArray(message?.content))
		return message.content.map((part: any) => part.text ?? "").join("");
	return "";
}

type Decision = { text?: string; tool?: { name: string; args: unknown } };

function decide(body: any): Decision {
	const messages = body.messages ?? [];
	const system = messages
		.filter((m: any) => m.role === "system")
		.map(textOf)
		.join("\n");
	const users = messages.filter((m: any) => m.role === "user").map(textOf);
	const lastUser = users.at(-1) ?? "";
	const toolNames = (body.tools ?? []).map((tool: any) => tool.function?.name).filter(Boolean);
	if (/title/i.test(system) && toolNames.length === 0) return { text: "Mock title" };
	if (/CALL-SUBAGENT/.test(lastUser) && toolNames.includes("subagent"))
		return {
			tool: {
				name: "subagent",
				args: { agent: "stepper", description: "child run", prompt: "CHILD TASK" },
			},
		};
	if (/CALL-WORKFLOW/.test(lastUser) && toolNames.includes("workflow"))
		return {
			tool: {
				name: "workflow",
				args: { tasks: [{ key: "child", agent: "stepper", task: "WORKFLOW CHILD TASK" }] },
			},
		};
	if (messages.at(-1)?.role === "tool") return { text: "mock saw the tool result" };
	return { text: `mock reply ${n}` };
}

function sse(chunks: any[]): string {
	return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

Bun.serve({
	// Loopback only: the mock must never be reachable from another host.
	hostname: "127.0.0.1",
	port: Number(process.env.MOCK_PORT ?? 41995),
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models"))
			return Response.json({ data: [{ id: "m1", object: "model" }] });
		const body: any = await request.json().catch(() => ({}));
		const id = ++n;
		const decision = decide(body);
		writeFileSync(
			`${dir}/${id}.json`,
			JSON.stringify({ path: url.pathname, decision, body }, null, 2),
		);
		const base = { id: `c${id}`, object: "chat.completion.chunk", created: 0, model: "m1" };
		const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
		if (body.stream === false) {
			return Response.json({
				id: `c${id}`,
				object: "chat.completion",
				choices: [
					{
						index: 0,
						message: decision.tool
							? {
									role: "assistant",
									content: null,
									tool_calls: [
										{
											id: `call_${id}`,
											type: "function",
											function: {
												name: decision.tool.name,
												arguments: JSON.stringify(decision.tool.args),
											},
										},
									],
								}
							: { role: "assistant", content: decision.text },
						finish_reason: decision.tool ? "tool_calls" : "stop",
					},
				],
				usage,
			});
		}
		const chunks = decision.tool
			? [
					{
						...base,
						choices: [
							{
								index: 0,
								delta: {
									role: "assistant",
									tool_calls: [
										{
											index: 0,
											id: `call_${id}`,
											type: "function",
											function: {
												name: decision.tool.name,
												arguments: JSON.stringify(decision.tool.args),
											},
										},
									],
								},
							},
						],
					},
					{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage },
				]
			: [
					{
						...base,
						choices: [{ index: 0, delta: { role: "assistant", content: decision.text } }],
					},
					{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
				];
		return new Response(sse(chunks), { headers: { "content-type": "text/event-stream" } });
	},
});
console.log("mock up");
