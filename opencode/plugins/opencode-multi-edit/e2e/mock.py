"""OpenAI-compatible mock: records every request; replies with an `edit` tool call when the last
user message contains EDITME (Pi-style input) or LEGACYEDIT (stock oldString/newString input)
and no tool result exists yet, else plain text."""
import json, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
PORT = int(sys.argv[1]); OUT = Path(sys.argv[2]); OUT.mkdir(parents=True, exist_ok=True)
N = {'n': 0}; L = threading.Lock()
EDIT_ARGS = json.dumps({"path": "target.txt", "edits": [
    {"oldText": "alpha", "newText": "ALPHA"}, {"oldText": "gamma", "newText": "GAMMA"}]})

LEGACY_ARGS = json.dumps({"path": "target.txt", "oldString": "beta", "newString": "BETA"})

def reply(data):
    msgs = data.get('messages', [])
    has_tool = any(m.get('role') == 'tool' for m in msgs)
    users = [m for m in msgs if m.get('role') == 'user']
    text = json.dumps(users[-1].get('content')) if users else ''
    if 'LEGACYEDIT' in text and not has_tool:
        return {"tool_calls": [{"index": 0, "id": "call_edit_2", "type": "function",
                                "function": {"name": "edit", "arguments": LEGACY_ARGS}}]}, "tool_calls"
    if 'EDITME' in text and not has_tool:
        return {"tool_calls": [{"index": 0, "id": "call_edit_1", "type": "function",
                                "function": {"name": "edit", "arguments": EDIT_ARGS}}]}, "tool_calls"
    return {"content": "done"}, "stop"

class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def send(self, code, body, ctype):
        self.send_response(code); self.send_header('content-type', ctype)
        self.send_header('content-length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        self.send(200, b'{"data":[],"object":"list"}', 'application/json')
    def do_POST(self):
        n = int(self.headers.get('content-length') or 0)
        data = json.loads(self.rfile.read(n) or b'{}')
        with L:
            N['n'] += 1; i = N['n']
        (OUT / f'req_{i:03d}.json').write_text(json.dumps({'path': self.path, 'json': data}, indent=1))
        delta, finish = reply(data)
        if data.get('stream'):
            chunks = [{"id": "x", "object": "chat.completion.chunk", "model": data.get('model'),
                       "choices": [{"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": None}]},
                      {"id": "x", "object": "chat.completion.chunk", "model": data.get('model'),
                       "choices": [{"index": 0, "delta": {}, "finish_reason": finish}],
                       "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}]
            body = ''.join(f'data: {json.dumps(c)}\n\n' for c in chunks) + 'data: [DONE]\n\n'
            self.send(200, body.encode(), 'text/event-stream')
        else:
            msg = {"role": "assistant", **delta}
            if 'tool_calls' in msg:
                for t in msg['tool_calls']: t.pop('index', None)
            body = {"id": "x", "object": "chat.completion", "model": data.get('model'),
                    "choices": [{"index": 0, "message": msg, "finish_reason": finish}],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}
            self.send(200, json.dumps(body).encode(), 'application/json')
print(f'listening {PORT}', flush=True)
ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
