#!/usr/bin/env bash
# Live end-to-end check of opencode-workflow against a local mock model.
#
# HARD RULE: this never reaches a real or hosted model. The only provider is a
# local mock, `provider.use` denies `opencode` and `*` and allows only `mock`,
# and the script aborts unless `opencode models` lists nothing but mock/*.
#
# Everything lives in a fresh temp dir (private XDG data/state/cache and OPENCODE_CONFIG_DIR); the
# background service and ~/.config/opencode are not touched.
#
# usage: bash e2e/check.sh            (from the plugin dir; needs bun and ~/.opencode/bin/opencode)
set -euo pipefail

plugin=$(cd "$(dirname "$0")/.." && pwd)
oc=${OPENCODE_BIN:-$HOME/.opencode/bin/opencode}
mock_port=${MOCK_PORT:-41999}
serve_port=${SERVE_PORT:-41888}
dir=$(mktemp -d /tmp/owf-e2e.XXXXXX)
mkdir -p "$dir"/{cfg,proj,xdg}
echo "work dir: $dir"

for port in "$mock_port" "$serve_port"; do
  if ss -ltn | grep -q ":$port "; then
    echo "port $port is busy" >&2
    exit 1
  fi
done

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
  "agents": {
    "stepper": { "mode": "subagent", "description": "test subagent", "system": "You are stepper." },
    "reviewer2": { "mode": "subagent", "description": "second test subagent", "system": "You are reviewer2." }
  },
  "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }],
  "plugins": [{ "package": "$plugin", "options": { "timeoutMs": 4000, "maxSteps": 3 } }]
}
EOF

export XDG_DATA_HOME=$dir/xdg/data XDG_STATE_HOME=$dir/xdg/state XDG_CACHE_HOME=$dir/xdg/cache
export OPENCODE_CONFIG_DIR=$dir/cfg OPENCODE_PASSWORD=e2e-local
pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; }
trap cleanup EXIT

(cd "$dir" && exec env MOCK_PORT="$mock_port" bun "$plugin/e2e/mock.ts" >mock.log 2>&1) &
pids+=($!)
sleep 1

# Gate: only the mock may be reachable.
models=$(cd "$dir/proj" && "$oc" models --standalone)
echo "models: $models"
if [ -z "$models" ] || printf '%s\n' "$models" | grep -qv '^mock/'; then
  echo "refusing to run: a non-mock model is available" >&2
  exit 1
fi

requests() { ls "$dir/reqs" 2>/dev/null | wc -l; }
show() { # print the tool result of the last `opencode run`
  python3 -c '
import json, sys
for line in open(sys.argv[1]):
    event = json.loads(line)
    if event["type"] == "tool_use":
        print(event["part"]["state"].get("output") or event["part"]["state"].get("error"))
' "$dir/run.out"
}
run() { (cd "$dir/proj" && "$oc" run --standalone --model mock/m1 --format json "$1" >"$dir/run.out" 2>"$dir/run.err"); }
script_payload() { # script_payload <name>: turn $dir/<name>.js into the CALL line the mock answers
  python3 -c 'import json,sys; print("CALL " + json.dumps({"script": open(sys.argv[1]).read()}))' \
    "$dir/$1.js" >"$dir/$1.call"
}
first_session() { head -1 "$dir/run.out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sessionID"])'; }
children() { # list children of a parent through a private server
  (cd "$dir/proj" && "$oc" api --standalone session.list --param parentID="$1") |
    python3 -c 'import json,sys; [print(" ", s["id"], s.get("parentID"), s.get("agent"), repr(s.get("title")), s.get("outcome")) for s in json.load(sys.stdin)["data"]]'
}

echo
echo "== chain"
run 'CALL {"chain":[{"key":"scan","agent":"stepper","task":"STEP:scan look","label":"Scan"},{"key":"fix","agent":"reviewer2","task":"STEP:fix using {previous}"}]}'
show
chain=$(first_session)
echo
echo "== tasks"
run 'CALL {"tasks":[{"key":"a","agent":"stepper","task":"STEP:a"},{"key":"b","agent":"reviewer2","task":"STEP:b"}]}'
show
tasks=$(first_session)
echo
echo "== timeout (timeoutMs 4000, child answers after 30 s)"
run 'CALL {"tasks":[{"key":"slow","agent":"stepper","task":"STEP:slow SLOW"}]}'
show
echo
echo "== script: the second step uses the first step's output"
cat >"$dir/script1.js" <<'JS'
const a = await agent({ agent: "stepper", task: "STEP:one" });
const b = await agent({ agent: "reviewer2", task: "STEP:two saw=" + a.text });
log("first=" + a.sessionID);
return b.text;
JS
script_payload script1
run "$(cat "$dir/script1.call")"
script=$(first_session)
show
out=$(show)
if printf '%s' "$out" | grep -q 'saw-prev=true'; then
  echo "OK: the second child saw the first step's output"
else
  echo "FAIL: the script did not pass the first output into the second step" >&2
  exit 1
fi
echo
echo "== script: a loop that stops on a condition"
cat >"$dir/script2.js" <<'JS'
let rounds = 0;
while (rounds < 5) {
  const step = await agent({ agent: "stepper", task: "LOOP:round" + rounds });
  rounds++;
  if (step.text === "done-2") break;
}
return { rounds };
JS
script_payload script2
run "$(cat "$dir/script2.call")"
show
out=$(show)
if printf '%s' "$out" | grep -q '"rounds": 3'; then
  echo "OK: the loop stopped on the child's answer after 3 rounds"
else
  echo "FAIL: the loop did not stop on the condition" >&2
  exit 1
fi
echo
echo "== script: parallel fan-out over three agents"
cat >"$dir/script3.js" <<'JS'
const fan = await parallel([
  { agent: "stepper", task: "STEP:p1" },
  { agent: "reviewer2", task: "STEP:p2" },
  { agent: "stepper", task: "STEP:p3" },
]);
return fan.map((step) => step.ok + ":" + step.text);
JS
script_payload script3
run "$(cat "$dir/script3.call")"
show
out=$(show)
if printf '%s' "$out" | grep -q 'output-of-p3'; then
  echo "OK: all three parallel steps reported"
else
  echo "FAIL: the parallel fan-out lost a step" >&2
  exit 1
fi
echo
echo "== script: over maxSteps (3)"
cat >"$dir/script4.js" <<'JS'
for (let i = 0; i < 5; i++) await agent({ agent: "stepper", task: "STEP:many" });
return "unreachable";
JS
script_payload script4
run "$(cat "$dir/script4.call")"
show
out=$(show)
if printf '%s' "$out" | grep -q 'already used its 3 agent steps'; then
  echo "OK: the script stopped at maxSteps with an error"
else
  echo "FAIL: maxSteps was not enforced inside the script" >&2
  exit 1
fi
echo
echo "== session.list({ parentID }) for the chain, the fan-out and the script"
children "$chain"
children "$tasks"
children "$script"

echo
echo "== user stop: start a SLOW fan-out, interrupt the parent after 2 s"
(cd "$dir/proj" && exec "$oc" serve --port "$serve_port" >"$dir/serve.log" 2>&1) &
pids+=($!)
server=http://127.0.0.1:$serve_port
# Poll for the port: the server's cold start takes 2-8 s here, and a fixed sleep made this flaky.
for _ in $(seq 1 120); do
  if (exec 3<>/dev/tcp/127.0.0.1/"$serve_port") 2>/dev/null; then break; fi
  sleep 0.25
done
if ! (exec 3<>/dev/tcp/127.0.0.1/"$serve_port") 2>/dev/null; then
  echo "FAIL: nothing listened on $serve_port after 30 s" >&2
  exit 1
fi
sleep 1
new_parent() { # retried: a fresh port can accept before the API routes are ready
  local attempt
  for attempt in $(seq 1 10); do
    if "$oc" api --server "$server" session.create \
      -d "{\"location\":{\"directory\":\"$dir/proj\"},\"agent\":\"build\",\"model\":{\"id\":\"m1\",\"providerID\":\"mock\"}}" 2>/dev/null |
      python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["id"])' 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  echo "FAIL: the private server never created a session" >&2
  exit 1
}

# stop_check <label> <prompt text>: interrupt the parent 2 s in, then fail if the mock sees a request.
stop_check() {
  local label=$1 text=$2 parent before after
  parent=$(new_parent)
  "$oc" api --server "$server" session.prompt --param sessionID="$parent" -d "$(python3 -c 'import json,sys; print(json.dumps({"text": sys.argv[1]}))' "$text")" >/dev/null
  sleep 2
  before=$(requests)
  "$oc" api --server "$server" session.interrupt --param sessionID="$parent" -d '{}'
  echo
  sleep 6
  after=$(requests)
  "$oc" api --server "$server" session.context --param sessionID="$parent" | python3 -c '
import json, sys
for m in json.load(sys.stdin)["data"]:
    detail = m.get("metadata") or ""
    if m["type"] == "assistant":
        detail = [c.get("state", {}).get("content", [{}])[0].get("text", "")[:120] for c in m["content"] if c.get("type") == "tool"]
    print(" ", m["type"], detail)
'
  echo "$label: model requests before the stop: $before, after: $after"
  if [ "$after" -ne "$before" ]; then
    echo "FAIL: the $label stop started another model request" >&2
    exit 1
  fi
  echo "OK ($label): no model request after the stop"
}

stop_check tasks 'CALL {"tasks":[{"key":"a","agent":"stepper","task":"STEP:a SLOW"},{"key":"b","agent":"reviewer2","task":"STEP:b SLOW"}]}'
cat >"$dir/script5.js" <<'JS'
const fan = await parallel([
  { agent: "stepper", task: "STEP:a SLOW" },
  { agent: "reviewer2", task: "STEP:b SLOW" },
]);
return fan.map((step) => step.ok);
JS
script_payload script5
stop_check script "$(cat "$dir/script5.call")"
