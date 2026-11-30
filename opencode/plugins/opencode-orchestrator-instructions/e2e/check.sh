#!/usr/bin/env bash
# Live end-to-end check of opencode-orchestrator-instructions on OpenCode 2.4.2.
#
# HARD RULE: this never reaches a real or hosted model. The only provider is a
# local mock, `provider.use` denies `opencode` and `*` and allows only `mock`,
# and the script aborts unless `opencode models` lists nothing but mock/*.
#
# Isolation: a fresh temp dir holds OPENCODE_CONFIG_DIR, HOME and the XDG dirs,
# so ~/.config/opencode, ~/.local/share/opencode and the background service are
# untouched. Every call uses --standalone.
#
# Proves, from the requests a mock model receives:
# 1. A root `build` request carries OpenCode's base prompt, AGENTS.md and the
#    orchestrator text once, after AGENTS.md and the date/env block.
# 2. The second turn of that session sends byte-identical system text.
# 3. A `subagent` child and a `workflow` child get the text nowhere.
# 4. The title request gets it nowhere.
# 5. A manual compaction request gets it nowhere (the plugin drops its own source).
# 6. With the bb profile as OPENCODE_CONFIG_DIR the plugin does not load.
# 7. Switching the primary agent inside one session (build -> plan -> build) keeps
#    the orchestrator block and never adds a second copy.
# 8. A session that starts on plan and switches to build behaves the same.
#
# usage: bash e2e/check.sh          (needs bun and ~/.opencode/bin/opencode)
set -euo pipefail

plugin=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$plugin/../.." && pwd)
oc=${OPENCODE_BIN:-$HOME/.opencode/bin/opencode}
mock_port=${MOCK_PORT:-41995}
serve_port=${SERVE_PORT:-41885}
dir=$(mktemp -d /tmp/ooi-e2e.XXXXXX)
mkdir -p "$dir"/{cfg/plugins,bbcfg/plugins,proj/data,xdg,home/dotfiles/agents}
echo "work dir: $dir"

for port in "$mock_port" "$serve_port"; do
  if ss -ltn | grep -q ":$port "; then
    echo "port $port is busy" >&2
    exit 1
  fi
done

# ---- fixture: the orchestrator file, AGENTS.md markers, a project ---------------
printf '# Orchestrator\n\nORCHESTRATOR-MARKER-BBB: appended by the plugin, never an agent system.\n' \
  >"$dir/home/dotfiles/agents/orchestrator.md"
printf 'GLOBAL-AGENTS-MARKER-AAA: shared rules every agent gets.\n' >"$dir/cfg/AGENTS.md"
printf 'BB-AGENTS-MARKER-CCC: shared rules every agent gets (bb profile).\n' >"$dir/bbcfg/AGENTS.md"
printf 'hello-from-data\n' >"$dir/proj/data.txt"

# Auto-loaded plugin directories, the way both real profiles load them.
ln -s "$plugin" "$dir/cfg/plugins/opencode-orchestrator-instructions"
ln -s "$repo/plugins/opencode-workflow" "$dir/cfg/plugins/opencode-workflow"
ln -s "$plugin" "$dir/bbcfg/plugins/opencode-orchestrator-instructions"
ln -s "$repo/plugins/opencode-workflow" "$dir/bbcfg/plugins/opencode-workflow"

provider_block() {
  cat <<EOF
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
  "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }],
EOF
}

# CLI profile: the plugin is auto-loaded with its default file (~/dotfiles/agents/orchestrator.md).
cat >"$dir/cfg/opencode.json" <<EOF
{
$(provider_block)
  "agents": {
    "stepper": { "mode": "subagent", "description": "test subagent", "system": "STEPPER-SYSTEM-DDD" }
  }
}
EOF

# bb profile: the shared base from the repo plus the repo's bb profile, which removes the plugin.
python3 - "$dir" "$repo" "$mock_port" <<'PY'
import json, sys
dir, repo, port = sys.argv[1], sys.argv[2], sys.argv[3]
base = json.load(open(f"{repo}/opencode.json"))
base["share"] = "disabled"
base["policies"] = [
    {"action": "provider.use", "resource": "*", "effect": "deny"},
    {"action": "provider.use", "resource": "opencode", "effect": "deny"},
    {"action": "provider.use", "resource": "mock", "effect": "allow"},
]
base["providers"] = {
    "mock": {
        "name": "Mock",
        "package": "@opencode/ai/providers/openai-compatible",
        "settings": {"baseURL": f"http://127.0.0.1:{port}/v1", "apiKey": "x"},
        "models": {"m1": {"name": "M1", "limit": {"context": 100000, "output": 4000}}},
    }
}
json.dump(base, open(f"{dir}/bbcfg/opencode.json", "w"), indent=2)
PY
cp "$repo/bb/opencode.jsonc" "$dir/bbcfg/opencode.jsonc"

export HOME=$dir/home
export XDG_DATA_HOME=$dir/xdg/data XDG_STATE_HOME=$dir/xdg/state XDG_CACHE_HOME=$dir/xdg/cache
export OPENCODE_PASSWORD=e2e-local
pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; }
trap cleanup EXIT

(cd "$dir" && exec env MOCK_PORT="$mock_port" REQS_DIR="$dir/reqs" bun "$plugin/e2e/mock.ts" >mock.log 2>&1) &
pids+=($!)
sleep 1

# ---- gate: only the mock may be reachable --------------------------------------
gate() { # gate <config dir> <label>
  local models
  models=$(cd "$dir/proj" && OPENCODE_CONFIG_DIR="$1" "$oc" models --standalone)
  echo "models ($2): $models"
  if [ -z "$models" ] || printf '%s\n' "$models" | grep -qv '^mock/'; then
    echo "refusing to run: a non-mock model is available" >&2
    exit 1
  fi
}
gate "$dir/cfg" cli
gate "$dir/bbcfg" bb

run() { # run <name> <config dir> <prompt> [session]
  local name=$1 cfg=$2 prompt=$3 session=${4:-}
  local args=(run --standalone --model mock/m1 --format json)
  [ -n "$session" ] && args+=(--session "$session")
  (cd "$dir/proj" && OPENCODE_CONFIG_DIR="$cfg" "$oc" "${args[@]}" "$prompt" >"$dir/run-$name.out" 2>"$dir/run-$name.err") ||
    echo "run $name exited non-zero; see $dir/run-$name.err"
}
first_session() { head -1 "$dir/run-$1.out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sessionID"])'; }

server="http://127.0.0.1:$serve_port"
start_server() { # start_server <config dir>: one server for the switchAgent cases
  (cd "$dir/proj" && exec env OPENCODE_CONFIG_DIR="$1" "$oc" serve --port "$serve_port" >"$dir/serve.log" 2>&1) &
  pids+=($!)
  for _ in $(seq 1 60); do
    if curl -sf -o /dev/null "$server/api/health" 2>/dev/null || curl -sf -o /dev/null "$server/" 2>/dev/null; then
      return 0
    fi
    sleep 0.5
  done
  echo "server on $server did not come up; see $dir/serve.log" >&2
  return 1
}
server_run() { # server_run <name> <prompt> [session] [agent]: a turn on that server
  local name=$1 prompt=$2 session=${3:-} agent=${4:-}
  local args=(run --server "$server" --model mock/m1 --format json)
  [ -n "$session" ] && args+=(--session "$session")
  [ -n "$agent" ] && args+=(--agent "$agent")
  (cd "$dir/proj" && OPENCODE_CONFIG_DIR="$dir/cfg" "$oc" "${args[@]}" "$prompt" >"$dir/run-$name.out" 2>"$dir/run-$name.err") ||
    echo "run $name exited non-zero; see $dir/run-$name.err"
}
switch_agent() { # switch_agent <session> <agent>: what Tab does between turns
  OPENCODE_CONFIG_DIR="$dir/cfg" "$oc" api --server "$server" session.switchAgent \
    --param sessionID="$1" -d "{\"agent\":\"$2\"}" >/dev/null 2>"$dir/switch.err" ||
    echo "session.switchAgent to $2 failed; see $dir/switch.err"
}

hdr() {
  echo
  echo "== $1"
}

hdr "1. first turn of a root session"
run first "$dir/cfg" "FIRST TURN"
session=$(first_session first)
echo "session: $session"

hdr "2. second turn of the same session"
run second "$dir/cfg" "SECOND TURN" "$session"

hdr "3. a built-in subagent child"
run subagent "$dir/cfg" "CALL-SUBAGENT"

hdr "4. a workflow child"
run workflow "$dir/cfg" "CALL-WORKFLOW"

hdr "5. the bb profile (plugin removed by id)"
run bb "$dir/bbcfg" "BB TURN"

hdr "6. a manual compaction of the root session"
start_server "$dir/cfg"
OPENCODE_CONFIG_DIR="$dir/cfg" "$oc" api --server "$server" session.compact \
  --param sessionID="$session" -d '{}' >/dev/null 2>"$dir/compact.err" || echo "compaction call failed; see $dir/compact.err"
for _ in $(seq 1 60); do
  if python3 - "$dir/reqs" <<'PY'
import glob, json, sys
for path in glob.glob(f"{sys.argv[1]}/*.json"):
    body = json.load(open(path))["body"]
    users = ["".join(p.get("text", "") for p in m.get("content") or []) if not isinstance(m.get("content"), str) else m["content"]
             for m in body.get("messages") or [] if m.get("role") == "user"]
    if users and "MUST summarize" in users[-1]:
        sys.exit(0)
sys.exit(1)
PY
  then break; fi
  sleep 0.5
done

# Switching cases. Tab in the TUI calls `session.switchAgent`, so that is what the
# first turn's session gets between turns; `--agent` on a continued session does
# nothing (verified: it leaves the session's agent as it is), so it must not be
# used to claim a switch. The turns run against one standalone server, which holds
# the session the switch applies to.
hdr "7. one root session switching build -> plan -> build"
server_run switch1 "SWITCH-TURN-ONE-BUILD" "" build
switch_session=$(first_session switch1)
echo "session: $switch_session"
switch_agent "$switch_session" plan
server_run switch2 "SWITCH-TURN-TWO-PLAN" "$switch_session"
switch_agent "$switch_session" build
server_run switch3 "SWITCH-TURN-THREE-BUILD" "$switch_session"

hdr "8. a root session starting on plan and switching to build"
server_run planfirst1 "PLANFIRST-TURN-ONE-PLAN" "" plan
planfirst_session=$(first_session planfirst1)
echo "session: $planfirst_session"
switch_agent "$planfirst_session" build
server_run planfirst2 "PLANFIRST-TURN-TWO-BUILD" "$planfirst_session"

# ---- assertions ----------------------------------------------------------------
fails=0
pass() { echo "PASS: $1"; }
fail() {
  echo "FAIL: $1" >&2
  fails=$((fails + 1))
}

python3 - "$dir" "$session" <<'PY' >"$dir/report.txt"
import glob, json, re, sys

dir, session = sys.argv[1], sys.argv[2]
ORCH = "ORCHESTRATOR-MARKER-BBB"
AGENTS = "GLOBAL-AGENTS-MARKER-AAA"
BB_AGENTS = "BB-AGENTS-MARKER-CCC"
CHILD_AGENT = "STEPPER-SYSTEM-DDD"
BASE = "You are an AI agent running in OpenCode"
# The orchestrator block as the server renders it: our instruction entry, one context tag.
BLOCK = re.compile(r'<context key="orchestrator-instructions">.*?</context>', re.S)
# The plan agent's own reminder. A switch mid-session arrives as a `<system-update>` user
# message (OpenCode's plan plugin reacts to `session.agent.selected`); a session created on
# plan also gets it spliced into its system text. Either way it is the evidence that a switch
# actually changed the agent of the session, so it is looked for in the whole request.
PLAN_ENTER = "You are in Plan mode."
PLAN_LEAVE = "NO LONGER in Plan mode."


def text_of(content):
    if isinstance(content, str):
        return content
    return "".join(part.get("text") or "" for part in content or [])


requests = []
for path in sorted(glob.glob(f"{dir}/reqs/*.json"), key=lambda p: int(p.rsplit("/", 1)[1][:-5])):
    captured = json.load(open(path))
    body = captured["body"]
    messages = body.get("messages") or []
    requests.append(
        {
            "name": path.rsplit("/", 1)[1],
            "system": "\n".join(text_of(m.get("content")) for m in messages if m.get("role") == "system"),
            "users": [text_of(m.get("content")) for m in messages if m.get("role") == "user"],
            # Everything the model saw, for evidence that an agent switch happened.
            "all": "\n".join(text_of(m.get("content")) for m in messages),
            "tools": [t["function"]["name"] for t in body.get("tools") or []],
        }
    )


def find(predicate, what):
    for request in requests:
        if predicate(request):
            return request
    raise SystemExit(f"FAIL: no captured request matches {what}")


title = find(lambda r: not r["tools"], "a title request (no tools)")
first = find(lambda r: "FIRST TURN" in r["users"] and r["tools"] and BASE in r["system"], "the first root turn")
second = find(lambda r: "SECOND TURN" in r["users"] and r["tools"], "the second root turn")
subagent = find(lambda r: CHILD_AGENT in r["system"] and any("CHILD TASK" in u for u in r["users"]), "the subagent child")
workflow = find(
    lambda r: CHILD_AGENT in r["system"] and any("WORKFLOW CHILD TASK" in u for u in r["users"]), "the workflow child"
)
compaction = find(lambda r: r["users"] and "MUST summarize" in r["users"][-1], "the compaction request")
bb = find(lambda r: "BB TURN" in r["users"] and r["tools"], "the bb root turn")


def outcome(ok):
    return "PASS" if ok else "FAIL"


print(f"requests captured: {len(requests)}; title={title['name']} first={first['name']} second={second['name']} "
      f"subagent={subagent['name']} workflow={workflow['name']} compaction={compaction['name']} bb={bb['name']}")

agents_at = first["system"].find(AGENTS)
env_at = first["system"].rfind("</env>")
orch_at = first["system"].find(ORCH)
print(f"root system chars: {len(first['system'])}; AGENTS.md at {agents_at}; </env> at {env_at}; orchestrator at {orch_at}; "
      f"count={first['system'].count(ORCH)}")
print(f"{outcome(BASE in first['system'])}: the root request keeps OpenCode's base prompt")
print(f"{outcome(AGENTS in first['system'])}: the root request contains AGENTS.md")
print(f"{outcome(first['system'].count(ORCH) == 1)}: the orchestrator text appears exactly once")
print(f"{outcome(agents_at >= 0 and orch_at > agents_at)}: it lands after AGENTS.md ({orch_at} > {agents_at})")
print(f"{outcome(env_at >= 0 and orch_at > env_at)}: it lands after the date/env block ({orch_at} > {env_at})")

print(f"{outcome(first['system'] == second['system'])}: the second turn's system text is byte-identical "
      f"({len(first['system'])} vs {len(second['system'])} chars)")
print(f"{outcome(second['system'].count(ORCH) == 1)}: the second turn carries it exactly once")

print(f"{outcome(ORCH not in subagent['system'])}: the subagent child has none of it")
print(f"{outcome(AGENTS in subagent['system'])}: the subagent child still gets AGENTS.md")
print(f"{outcome(ORCH not in workflow['system'])}: the workflow child has none of it")
print(f"{outcome(AGENTS in workflow['system'])}: the workflow child still gets AGENTS.md")
print(f"{outcome(ORCH not in title['system'])}: the title request has none of it")
print(f"{outcome(ORCH not in compaction['system'])}: the compaction request has none of it")
print(f"{outcome(AGENTS in compaction['system'])}: the compaction request keeps the rest of the instructions")

print(f"{outcome(ORCH not in bb['system'])}: the bb profile does not load the plugin (no orchestrator text)")
print(f"{outcome(BB_AGENTS in bb['system'])}: the bb profile still loads its AGENTS.md")
print(f"{outcome('workflow' not in bb['tools'])}: the bb profile still removes opencode-workflow")


def turn(marker):
    return find(lambda r: any(marker in u for u in r["users"]) and r["tools"], f"the {marker} turn")


def switching(label, turns):
    # One session, several user-facing primary agents. Only the orchestrator block must be
    # stable across the switches; the plan agent's own reminder moves around it (a switch
    # mid-session adds a `<system-update>` user message, a session created on plan also gets
    # it spliced into its system text), so the whole system text need not be identical.
    print()
    print(f"{label}:")
    blocks, rels, systems, evidence = [], [], [], []
    for agent, marker, expect in turns:
        request = turn(marker)
        system = request["system"]
        match = BLOCK.search(system)
        agents_at = system.find(AGENTS)
        block_at = match.start() if match else -1
        systems.append(system)
        blocks.append(match.group(0) if match else None)
        rels.append(block_at - agents_at)
        # The latest reminder wins: earlier turns' reminders stay in the history.
        all_text = request["all"]
        enter_at, leave_at = all_text.rfind(PLAN_ENTER), all_text.rfind(PLAN_LEAVE)
        seen = "plan" if enter_at > leave_at else "left-plan" if leave_at >= 0 else "never-plan"
        evidence.append(seen == expect)
        print(
            f"  turn {len(systems)} {agent:5} {marker:24} request={request['name']:9} chars={len(system)} "
            f"AGENTS@{agents_at} orchestrator@{block_at} rel={block_at - agents_at} "
            f"count={system.count(ORCH)} base={BASE in system} plan={seen}"
        )
    byte_identical = [systems[0] == other for other in systems[1:]]
    plan_at = [str(i + 1) for i, seen in enumerate(evidence) if turns[i][2] == "plan"]
    print(f"  full system text identical to turn 1: {byte_identical}")
    print(
        f"{outcome(all(evidence))}: every switch took effect (turn {' and '.join(plan_at)} "
        f"{'are' if len(plan_at) > 1 else 'is'} a real plan turn, and each switch back carries the leave reminder)"
    )
    print(f"{outcome(all(BASE in s for s in systems))}: every turn keeps OpenCode's base prompt")
    print(f"{outcome(all(AGENTS in s for s in systems))}: every turn contains AGENTS.md")
    print(
        f"{outcome(all(s.count(ORCH) == 1 for s in systems))}: the orchestrator text appears exactly once in every "
        f"turn (a switch adds no second copy)"
    )
    print(
        f"{outcome(blocks[0] is not None and len(set(blocks)) == 1)}: the orchestrator block bytes are identical "
        f"in all {len(blocks)} turns"
    )
    print(
        f"{outcome(len(set(rels)) == 1 and rels[0] >= 0)}: its position relative to AGENTS.md is identical "
        f"in all {len(blocks)} turns (rel={rels[0]})"
    )


switching(
    "7. build -> plan -> build in one session",
    [
        ("build", "SWITCH-TURN-ONE-BUILD", "never-plan"),
        ("plan", "SWITCH-TURN-TWO-PLAN", "plan"),
        ("build", "SWITCH-TURN-THREE-BUILD", "left-plan"),
    ],
)
switching(
    "8. plan -> build in one session",
    [("plan", "PLANFIRST-TURN-ONE-PLAN", "plan"), ("build", "PLANFIRST-TURN-TWO-BUILD", "left-plan")],
)
PY
cat "$dir/report.txt"
fails=$((fails + $(grep -c '^FAIL' "$dir/report.txt" || true)))

echo
if [ "$fails" -eq 0 ]; then
  echo "OK: all checks passed"
else
  echo "FAILED: $fails check(s)" >&2
  exit 1
fi
