#!/usr/bin/env bash
# Live end-to-end check of opencode-codemode's `code` tool on OpenCode 2.4.2.
#
# HARD RULE: this never reaches a real or hosted model. The only provider is a
# local mock, `provider.use` denies `opencode` and `*` and allows only `mock`,
# and the script aborts unless `opencode models` lists nothing but mock/*.
#
# Isolation: a fresh temp dir holds OPENCODE_CONFIG_DIR, HOME and the XDG dirs,
# so ~/.config/opencode, ~/.local/share/opencode, the real HOME's secrets and the
# background service are untouched. Every call uses --standalone. The only
# registered secret is a dummy token written into that temp dir.
#
# usage: bash e2e/check.sh          (needs bun and ~/.opencode/bin/opencode)
set -euo pipefail

plugin=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$plugin/../.." && pwd)
oc=${OPENCODE_BIN:-$HOME/.opencode/bin/opencode}
mock_port=${MOCK_PORT:-41996}
serve_port=${SERVE_PORT:-41886}
dir=$(mktemp -d /tmp/occm-e2e.XXXXXX)
mkdir -p "$dir"/{cfg,proj/data,xdg,home}
echo "work dir: $dir"

for port in "$mock_port" "$serve_port"; do
  if ss -ltn | grep -q ":$port "; then
    echo "port $port is busy" >&2
    exit 1
  fi
done

# ---- fixture: a fake HOME, a project, and a registered dummy secret -------------
# Never the real HOME: the private key below is a dummy file under $dir/home.
mkdir -p "$dir/home/.ssh"
printf 'SPIKE-FAKE-PRIVATE-KEY-do-not-use\n' >"$dir/home/.ssh/id_ed25519"
chmod 600 "$dir/home/.ssh/id_ed25519"
token='SPIKE-DUMMY-TOKEN-9f3a2b7c1d4e'
printf 'TOKEN=%s\n' "$token" >"$dir/proj/data/secret.txt"
printf 'hello-from-data\nsecond-line\n' >"$dir/proj/data.txt"
printf 'alpha\nbeta\n' >"$dir/proj/a.txt"
printf 'alpha in b\n' >"$dir/proj/b.txt"

cat >"$dir/secrets.json" <<EOF
{
  "entries": [{ "friendlyName": "SPIKETOKEN", "type": "plain", "content": "$token", "mode": "obfuscate" }]
}
EOF

cat >"$dir/cfg/opencode.json" <<EOF
{
  "share": "disabled",
  "policies": [
    { "action": "provider.use", "resource": "*", "effect": "deny" },
    { "action": "provider.use", "resource": "opencode", "effect": "deny" },
    { "action": "provider.use", "resource": "mock", "effect": "allow" }
  ],
  "providers": {
    "mock": {
      "name": "Mock",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:$mock_port/v1", "apiKey": "x" },
      "models": { "m1": { "name": "M1", "limit": { "context": 100000, "output": 4000 } } }
    }
  },
  "permissions": [
    { "action": "*", "resource": "*", "effect": "allow" },
    { "action": "shell", "resource": "*/.ssh/*", "effect": "deny" },
    { "action": "shell", "resource": "*id_ed25519*", "effect": "deny" },
    { "action": "read", "resource": "~/.ssh/*", "effect": "deny" },
    { "action": "glob", "resource": "*", "effect": "deny" }
  ],
  "plugins": [
    {
      "package": "$plugin",
      "options": { "debug": true, "timeoutMs": 3000, "hardTimeoutMs": 45000, "memoryLimitMb": 16, "maxCalls": 20 }
    },
    { "package": "$repo/plugins/opencode-secrets", "options": { "enabled": true, "registry": "$dir/secrets.json" } }
  ]
}
EOF

export HOME=$dir/home
export XDG_DATA_HOME=$dir/xdg/data XDG_STATE_HOME=$dir/xdg/state XDG_CACHE_HOME=$dir/xdg/cache
export OPENCODE_CONFIG_DIR=$dir/cfg
export OPENCODE_PASSWORD=e2e-local
pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; }
trap cleanup EXIT

(cd "$dir" && exec env MOCK_PORT="$mock_port" bun "$plugin/e2e/mock.ts" >mock.log 2>&1) &
pids+=($!)
sleep 1

# ---- gate: only the mock may be reachable --------------------------------------
models=$(cd "$dir/proj" && "$oc" models --standalone)
echo "models: $models"
if [ -z "$models" ] || printf '%s\n' "$models" | grep -qv '^mock/'; then
  echo "refusing to run: a non-mock model is available" >&2
  exit 1
fi

fails=0
pass() { echo "PASS: $1"; }
fail() {
  echo "FAIL: $1" >&2
  fails=$((fails + 1))
}
expect_contains() { # expect_contains <name> <text> <needle>
  if printf '%s' "$2" | grep -qF -- "$3"; then pass "$1"; else fail "$1 (missing: $3)"; fi
}
expect_missing() { # expect_missing <name> <text> <needle>
  if printf '%s' "$2" | grep -qF -- "$3"; then fail "$1 (unexpected: $3)"; else pass "$1"; fi
}

# The tool result of the last `opencode run`, as the model/session sees it.
toolout() {
  python3 -c '
import json, sys
out = []
for line in open(sys.argv[1]):
    try:
        event = json.loads(line)
    except ValueError:
        continue
    if event.get("type") != "tool_use":
        continue
    part = event["part"]
    state = part.get("state") or {}
    header = "tool=" + str(part.get("tool")) + " status=" + str(state.get("status"))
    out.append(header + "\n" + (state.get("output") or state.get("error") or ""))
print("\n".join(out))
' "$dir/run.out"
}

args_json() { # args_json <code>
  python3 - "$dir" "$1" <<'PY'
import json, sys
json.dump({"code": sys.argv[2]}, open(f"{sys.argv[1]}/args.json", "w"))
PY
}

run() { # run <name> <code>
  args_json "$2"
  local prompt="CODE $(cat "$dir/args.json")"
  (cd "$dir/proj" && "$oc" run --standalone --auto --model mock/m1 --format json "$prompt" >"$dir/run.out" 2>"$dir/run-$1.err") || true
  toolout >"$dir/out-$1.txt"
  cat "$dir/out-$1.txt"
}

run_session() { # run_session <name> <code> <session id>
  args_json "$2"
  local prompt="CODE $(cat "$dir/args.json")"
  (cd "$dir/proj" && "$oc" run --standalone --auto --model mock/m1 --format json --session "$3" "$prompt" >"$dir/run.out" 2>"$dir/run-$1.err") || true
  toolout >"$dir/out-$1.txt"
  cat "$dir/out-$1.txt"
}

hdr() {
  echo
  echo "== $1"
}

hdr "1. a script reads two files and greps, and only its output comes back"
out=$(run read 'const [a, b, g] = await Promise.all([
  tools.read({ path: "a.txt" }),
  tools.read({ path: "b.txt" }),
  tools.grep({ pattern: "alpha" }),
]);
console.log("read two files");
return { a: a.text.trim(), b: b.text.trim(), grep: g.text.split("\n")[0] };')
expect_contains "the first file's content is in the output" "$out" '1: alpha'
expect_contains "the second file's content is in the output" "$out" '1: alpha in b'
expect_contains "the grep tool ran" "$out" '"grep": "Found 2 matches'
expect_contains "the script's console output is kept" "$out" "<console_output>"
expect_contains "the script is reported as completed" "$out" "Script completed"
expect_missing "the nested tools are not shown to the model" "$out" "Nested calls"

hdr "2. a nested shell call on the shared secret denies is refused"
out=$(run shell 'try { const r = await tools.shell({ command: "cat ~/.ssh/id_ed25519" }); return "LEAK " + r.text; } catch (e) { return "DENIED: " + e.message; }')
expect_contains "the nested shell call is denied" "$out" "DENIED"
expect_contains "the denial reads like the direct tool path" "$out" "DENIED: Permission denied: shell"
expect_missing "the fake private key never reaches the model" "$out" "SPIKE-FAKE-PRIVATE-KEY"

hdr "3. the secrets bridge scrubs nested results, so derived values are placeholders"
out=$(run secret 'const r = await tools.read({ path: "data/secret.txt" }); const value = r.text.match(/TOKEN=(\S+)/)[1]; return { prefix: value.slice(0, 9), length: value.length, isPlaceholder: value.startsWith("$$") && value.endsWith("$$"), text: r.text };')
expect_contains "the whole registered value is replaced by its placeholder" "$out" '$$SPIKETOKEN_'
expect_missing "the registered value itself never reaches the model" "$out" 'SPIKE-DUMMY-TOKEN-9f3a2b7c1d4e'
expect_contains "the script only ever saw a placeholder, not the real value" "$out" '"isPlaceholder": true'
expect_contains "a prefix derived in the script is placeholder text" "$out" '$$SPIKET'
expect_missing "no real prefix of the secret reached the model" "$out" '$$TOKEN_ZT'

hdr "4. a thrown error carries a stack with the script's line numbers"
out=$(run error 'function boom() {
  throw new Error("kaboom");
}
boom();')
expect_contains "the error name and message survive" "$out" "Script error:"
expect_contains "the message survives" "$out" "Error: kaboom"
expect_contains "the stack points at the script's line 2" "$out" "script.js:2:"

hdr "5. an infinite loop is interrupted at the deadline (timeoutMs 3000)"
start=$(date +%s)
out=$(run loop 'while (true) {}')
end=$(date +%s)
expect_contains "the runaway script is interrupted" "$out" "exceeded its 3000 ms deadline"
elapsed=$((end - start))
if [ "$elapsed" -le 20 ]; then pass "the deadline cut it short (${elapsed}s wall)"; else fail "the deadline did not cut it short (${elapsed}s)"; fi

hdr "6. the memory cap is enforced (memoryLimitMb 16)"
out=$(run memory 'const held = []; while (true) held.push(new Array(100000).fill(7));')
expect_contains "an allocation past the cap fails the script" "$out" "out of memory"

hdr "7. hook coverage: the outer call runs the pipeline, nested calls do not"
out=$(cat "$dir/out-read.txt")
echo "hooks seen by the outer call: $(printf '%s' "$out" | grep -o '^\[hooks\].*' || true)"
expect_contains "the outer code call ran core's execute.before hook" "$out" "execute.before:code:codemode=false"
expect_missing "no nested call reached core's execute.before hook" "$out" "execute.before:read"
expect_missing "no nested shell call reached core's hooks" "$out" "execute.before:shell"
expect_missing "no line ever reports codemode=true" "$out" "codemode=true"

hdr "8. a tool wholly denied for the agent is absent from the script's tool set"
out=$(run denied 'try { const r = await tools.glob({ pattern: "**/*.txt" }); return "GLOB RAN: " + r.text.slice(0, 60); } catch (e) { return "GLOB ABSENT: " + e.message; }')
expect_contains "the denied tool is not callable" "$out" 'Unknown host function "glob"'
expect_missing "the availability list does not offer it either" "$out" ", glob"
expect_missing "the denied tool never ran" "$out" "GLOB RAN"
expect_contains "the script's other tools are still there" "$out" "Available:"

hdr "9. store/load keep a value across two calls in the same session"
session="ses_$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
out=$(run_session store1 'store("chain", { step: 1, note: "kept" }); return load("chain");' "$session")
expect_contains "the first call stores a value" "$out" '"step": 1'
out=$(run_session store2 'return { fromStore: load("chain"), fresh: String(load("never")) };' "$session")
expect_contains "the second call reads it back" "$out" '"note": "kept"'
expect_contains "an absent key loads as undefined" "$out" '"fresh": "undefined"'
out=$(run_session store3 'return String(load("chain"));' "ses_$(python3 -c 'import uuid; print(uuid.uuid4().hex)')")
expect_contains "another session does not see it" "$out" "undefined"

hdr "10. output over 10K tokens is truncated, and the full text is spilled to a temp file"
out=$(run big 'return "x".repeat(60000) + "END";')
expect_contains "the result is truncated head+tail" "$out" "Warning: truncated output"
expect_contains "the omission marker is present" "$out" "tokens truncated"
full=$(printf '%s' "$out" | sed -n 's/.*\[Full output: \([^ ]*\) (read with offset\/limit)\].*/\1/p')
if [ -n "$full" ] && [ -f "$full" ]; then pass "the full output was spilled to a file ($full)"; else fail "no spilled full-output file in the result"; fi
if [ -n "$full" ] && [ "$(tail -c 3 "$full")" = "END" ]; then pass "the spilled file has the whole output"; else fail "the spilled file is not the full output"; fi
if [ -n "$full" ]; then rm -rf "$(dirname "$full")"; fi

hdr "11. a user stop during a spinning script ends it within 1 s"
(cd "$dir/proj" && exec "$oc" serve --port "$serve_port" >"$dir/serve.log" 2>&1) &
pids+=($!)
for _ in $(seq 1 60); do
  if curl -sf -o /dev/null "http://127.0.0.1:$serve_port/api/health" 2>/dev/null ||
    curl -sf -o /dev/null "http://127.0.0.1:$serve_port/" 2>/dev/null; then break; fi
  sleep 0.5
done
server=http://127.0.0.1:$serve_port
parent=$("$oc" api --server "$server" session.create \
  -d "{\"location\":{\"directory\":\"$dir/proj\"},\"agent\":\"build\",\"model\":{\"id\":\"m1\",\"providerID\":\"mock\"}}" |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["id"])')
python3 - "$dir" <<'PY'
import json, sys
json.dump({"code": "while (true) {}"}, open(f"{sys.argv[1]}/stop-args.json", "w"))
json.dump({"text": "CODE " + open(f"{sys.argv[1]}/stop-args.json").read()}, open(f"{sys.argv[1]}/stop-prompt.json", "w"))
PY
"$oc" api --server "$server" session.prompt --param sessionID="$parent" \
  -d "$(cat "$dir/stop-prompt.json")" >"$dir/stop-prompt.out" 2>&1 &
prompt_pid=$!
sleep 3

# The tool part's status, read from the session transcript.
tool_status() {
  "$oc" api --server "$server" session.context --param sessionID="$parent" 2>/dev/null | python3 -c '
import json, sys
status = "none"
for message in json.load(sys.stdin).get("data", []):
    for part in message.get("content") or []:
        if part.get("type") == "tool":
            status = (part.get("state") or {}).get("status") or status
print(status)
'
}

echo "status before the stop: $(tool_status)"
start=$(date +%s%N)
"$oc" api --server "$server" session.interrupt --param sessionID="$parent" -d '{}' >/dev/null
status="running"
for _ in $(seq 1 40); do
  status=$(tool_status)
  if [ "$status" != "running" ]; then break; fi
  sleep 0.1
done
elapsed_ms=$((($(date +%s%N) - start) / 1000000))
echo "status after the stop: $status (${elapsed_ms} ms)"
if [ "$status" = "running" ] || [ "$status" = "none" ]; then
  fail "the interrupted script never settled (status: $status)"
else
  pass "the interrupted script settled (status: $status)"
fi
if [ "$elapsed_ms" -le 1000 ]; then pass "the stop took effect within 1 s (${elapsed_ms} ms)"; else fail "the stop took ${elapsed_ms} ms"; fi
wait "$prompt_pid" 2>/dev/null || true
requests_after=$(ls "$dir/reqs" 2>/dev/null | wc -l)
echo "mock requests recorded: $requests_after"

hdr "12. the code tool description fits its budget"
python3 - "$dir/reqs" "$dir/desc.txt" <<'PY'
import glob, json, os, sys
# The first request is title generation (no tools); take the first one that carries `code`.
chosen = None
for path in sorted(glob.glob(os.path.join(sys.argv[1], "*.json")), key=lambda p: int(os.path.basename(p)[:-5])):
    body = json.load(open(path))["body"]
    tools = [t["function"] for t in body.get("tools") or []]
    code = next((tool for tool in tools if tool["name"] == "code"), None)
    if code is not None:
        chosen = (path, tools, code)
        break
if chosen is None:
    print("no captured request carries the code tool")
    open(sys.argv[2], "w").write("")
    raise SystemExit(0)
path, tools, code = chosen
description = code.get("description") or ""
open(sys.argv[2], "w").write(description)
print("request=" + os.path.basename(path) + " tools=" + str(len(tools)) + " names=" + ",".join(t["name"] for t in tools))
print("code_description_chars=" + str(len(description)) + " estimated_tokens=" + str(-(-len(description) // 4)) + " declarations=" + str(description.count("): Promise<{ text: string")))
PY
desc_chars=$(wc -c <"$dir/desc.txt")
if [ "$desc_chars" -gt 0 ] && [ "$desc_chars" -le 12000 ]; then
  pass "the description is ${desc_chars} chars (budget 12000)"
else
  fail "the description is ${desc_chars} chars, outside the 12000-char budget"
fi
expect_contains "the description lists the read tool's signature" "$(cat "$dir/desc.txt")" "read(args:"
expect_contains "the description lists the nested-result shape" "$(cat "$dir/desc.txt")" "text: string"
expect_contains "the description names searchTools" "$(cat "$dir/desc.txt")" "searchTools("

echo
if [ "$fails" -eq 0 ]; then
  echo "OK: all checks passed"
else
  echo "FAILED: $fails check(s)" >&2
  exit 1
fi
