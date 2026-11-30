// Scripted OpenAI-compatible mock. Records every request body to reqs/N.json.
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("reqs", { recursive: true });
let n = 0;
function textOf(m: any): string {
	if (typeof m?.content === "string") return m.content;
	if (Array.isArray(m?.content)) return m.content.map((p: any) => p.text ?? "").join("");
	return "";
}
function decide(body: any): { text?: string; tool?: { name: string; args: any } } {
	const msgs = body.messages ?? [];
	const sys = msgs
		.filter((m: any) => m.role === "system")
		.map(textOf)
		.join("\n");
	const users = msgs.filter((m: any) => m.role === "user").map(textOf);
	const lastUser = users.at(-1) ?? "";
	const last = msgs.at(-1);
	const tools = (body.tools ?? []).map((t: any) => t.function?.name);
	if (/title/i.test(sys) && !tools.length) return { text: "Mock title" };
	if (last?.role === "tool") return { text: "parent done" };
	const call = lastUser.match(/CALL (\{.*\})/s);
	if (call && tools.includes("workflow"))
		return { tool: { name: "workflow", args: JSON.parse(call[1]) } };
	const m = lastUser.match(/STEP:(\w+)/);
	if (m) {
		if (lastUser.includes("SLOW")) return { text: `SLOW` };
		return { text: `output-of-${m[1]} (saw-prev=${/output-of-/.test(lastUser)})` };
	}
	// A script's loop: round 2 answers `done-2`, which is what the e2e script breaks on.
	const loop = lastUser.match(/LOOP:round(\d+)/);
	if (loop) return { text: `done-${loop[1]}` };
	return { text: `no-op; tools=${tools.join(",")}` };
}
function sse(chunks: any[]) {
	return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
}
Bun.serve({
	// Loopback only: the mock must never be reachable from another host.
	hostname: "127.0.0.1",
	port: Number(process.env.MOCK_PORT ?? 41999),
	async fetch(req) {
		const url = new URL(req.url);
		if (url.pathname.endsWith("/models"))
			return Response.json({ data: [{ id: "m1", object: "model" }] });
		const body = await req.json().catch(() => ({}));
		const id = ++n;
		const d = decide(body);
		writeFileSync(
			`reqs/${id}.json`,
			JSON.stringify(
				{ path: url.pathname, time: new Date().toISOString(), decision: d, body },
				null,
				2,
			),
		);
		const base = { id: `c${id}`, object: "chat.completion.chunk", created: 0, model: "m1" };
		// A child step whose task contains SLOW answers after 30 s (to exercise stop and timeouts).
		const delay = d.text === "SLOW" ? 30000 : 0;
		if (delay) await Bun.sleep(delay);
		const chunks = d.tool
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
											function: { name: d.tool.name, arguments: JSON.stringify(d.tool.args) },
										},
									],
								},
							},
						],
					},
					{
						...base,
						choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					},
				]
			: [
					{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: d.text } }] },
					{
						...base,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					},
				];
		if (body.stream === false)
			return Response.json({
				id: `c${id}`,
				object: "chat.completion",
				choices: [
					{
						index: 0,
						message: d.tool
							? {
									role: "assistant",
									content: null,
									tool_calls: [
										{
											id: `call_${id}`,
											type: "function",
											function: { name: d.tool.name, arguments: JSON.stringify(d.tool.args) },
										},
									],
								}
							: { role: "assistant", content: d.text },
						finish_reason: d.tool ? "tool_calls" : "stop",
					},
				],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
		return new Response(sse(chunks), { headers: { "content-type": "text/event-stream" } });
	},
});
console.log("mock up");
