#!/usr/bin/env bash
# serena-mcp guard: lean-mcp protocol negotiation (offline stub), profile home
# expansion (offline), path-free harness entries, and the lean surface verified
# live through uvx (no installed serena needed).
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
profile="$repo/scripts/lean-mcp-profiles/serena-lean.json"
proxy="$repo/scripts/lean-mcp"

fail=0
[ -x "$proxy" ] || {
  echo "lean-mcp proxy missing"
  fail=1
}
[ -f "$profile" ] || {
  echo "profile missing"
  fail=1
}
command -v uvx >/dev/null || {
  echo "uvx missing (the profile runs serena through uvx)"
  fail=1
}
# Harness entries name the profile, not a path, so they work on every machine.
for cfg in "$repo/pi/mcp-adapter.json" "$repo/opencode/opencode.json"; do
  grep -q '"lean-mcp", *"serena-lean"\|"args": *\["serena-lean"\]' "$cfg" || {
    echo "$cfg: serena entry is not 'lean-mcp serena-lean'"
    fail=1
  }
done
[ -f "$repo/scripts/lean-mcp-profiles/serena-code-intel.yml" ] || {
  echo "lean mode missing"
  fail=1
}

# 1. Protocol negotiation, offline: a stub upstream answers server/discover with a
# 2026-07-28 result, so a proxy that forwards the probe (or the client's revision)
# lets the client negotiate an era whose result shapes this proxy does not build.
if [ "$fail" -eq 0 ]; then
  python3 - "$proxy" <<'PY' || fail=1
import json, pathlib, queue, subprocess, sys, tempfile, textwrap, threading, time

proxy = sys.argv[1]
STUB = textwrap.dedent("""
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const log = process.env.STUB_LOG;
    const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      if (!line.trim()) return;
      appendFileSync(log, line + "\\n");
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } } });
      } else if (msg.method === "tools/list") {
        send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "stub_tool", description: "Stub tool for the negotiation guard.", inputSchema: { type: "object", properties: {} } }] } });
      } else if (msg.method === "server/discover") {
        send({ jsonrpc: "2.0", id: msg.id, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, resultType: "complete" } });
      } else if (msg.id != null) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      }
    });
""")

failures = []


def check(cond, message):
    if not cond:
        failures.append(message)


def run_client(tmp, requested, probe):
    stub_log = tmp / f"upstream-{requested}.jsonl"
    stub_log.write_text("")
    (tmp / "upstream.mjs").write_text(STUB)
    profile = tmp / f"profile-{requested}.json"
    profile.write_text(json.dumps({
        "upstream": {
            "command": "node",
            "args": [str(tmp / "upstream.mjs")],
            "env": {"STUB_LOG": str(stub_log)},
        },
        "tools": {"compactDescriptions": 60},
    }))
    proc = subprocess.Popen([proxy, str(profile)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True, bufsize=1)
    responses = {}
    wanted = {1, 2}
    lines = queue.Queue()

    def pump():
        for line in proc.stdout:
            lines.put(line)

    threading.Thread(target=pump, daemon=True).start()
    try:
        def send(msg):
            proc.stdin.write(json.dumps(msg) + "\n")
            proc.stdin.flush()

        if probe:
            send({"jsonrpc": "2.0", "id": "probe", "method": "server/discover",
                  "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": requested}}})
            wanted.add("probe")
        send({"jsonrpc": "2.0", "id": 1, "method": "initialize",
              "params": {"protocolVersion": requested, "capabilities": {}, "clientInfo": {"name": "guard", "version": "0"}}})
        send({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
        send({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})

        deadline = time.time() + 20
        while time.time() < deadline and not wanted <= set(responses):
            try:
                line = lines.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if "id" in msg and ("result" in msg or "error" in msg):
                responses[msg["id"]] = msg
    finally:
        proc.kill()

    seen = [json.loads(l) for l in stub_log.read_text().splitlines() if l.strip()]
    return responses, seen


with tempfile.TemporaryDirectory() as td:
    tmp = pathlib.Path(td)
    # modern client: probes for 2026-07-28 before initializing
    modern, modern_seen = run_client(tmp, "2026-07-28", probe=True)
    check(modern.get("probe", {}).get("error", {}).get("code") == -32601,
          "server/discover was not refused with -32601 (a 2026-07-28 client must fall back to initialize)")
    # legacy client: initialize only, the way pre-2026 clients open
    legacy, legacy_seen = run_client(tmp, "2024-11-05", probe=False)

    for label, responses, seen, requested in (("modern", modern, modern_seen, "2026-07-28"),
                                              ("legacy", legacy, legacy_seen, "2024-11-05")):
        init = responses.get(1, {})
        check(init.get("result", {}).get("protocolVersion") == "2024-11-05",
              f"{label} client: negotiated protocolVersion {init.get('result', {}).get('protocolVersion')!r}, expected '2024-11-05'")
        tools = responses.get(2, {}).get("result", {})
        names = [t.get("name") for t in tools.get("tools", [])]
        check("stub_tool" in names, f"{label} client: tools/list did not carry the upstream tool (got {names})")
        check("resultType" not in tools,
              f"{label} client: tools/list carried a 2026-07-28 resultType while negotiating 2024-11-05")
        upstream_init = [m for m in seen if m.get("method") == "initialize"]
        check(len(upstream_init) == 1, f"{label} client: upstream saw {len(upstream_init)} initialize requests, expected 1")
        if upstream_init:
            check(upstream_init[0].get("params", {}).get("protocolVersion") == "2024-11-05",
                  f"{label} client: upstream was initialized at {upstream_init[0].get('params', {}).get('protocolVersion')!r}, expected '2024-11-05'")
        check(not [m for m in seen if m.get("method") == "server/discover"],
              f"{label} client: server/discover was forwarded to the upstream")

if failures:
    for f in failures:
        print(f"lean-mcp negotiation: {f}")
    sys.exit(1)
print("lean-mcp negotiation: ok (modern probe refused, 2024-11-05 on both sides)")
PY
fi

if [ "$fail" -eq 0 ]; then
  # 2. Profile home expansion: ~, $HOME and ${HOME} in command/args/cwd/envFile, so a
  #    shared profile names the home directory instead of /home/<user>. Only those
  #    exact forms expand: $HOMEX and ~user must reach the upstream unchanged.
  tmp=$(mktemp -d)
  mkdir -p "$tmp/home/bin" "$tmp/home/sub"
  cat >"$tmp/home/bin/stub.mjs" <<'JS'
import { appendFileSync } from "node:fs";
appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd() }) + "\n");
JS
  cat >"$tmp/profile.json" <<JSON
{
  "upstream": {
    "command": "node",
    "args": ["~/bin/stub.mjs", "\$HOME/one", "\${HOME}/two", "\$HOMEX/three", "~user/four"],
    "cwd": "~/sub",
    "env": { "STUB_LOG": "$tmp/argv.log" }
  }
}
JSON
  HOME="$tmp/home" timeout 20 "$proxy" "$tmp/profile.json" >/dev/null 2>&1 || true
  got=$(head -1 "$tmp/argv.log" 2>/dev/null || true)
  want=$(printf '{"argv":["%s/bin/stub.mjs","%s/one","%s/two","$HOMEX/three","~user/four"],"cwd":"%s/sub"}' \
    "$tmp/home" "$tmp/home" "$tmp/home" "$tmp/home")
  rm -rf "$tmp"
  [ "$got" = "$want" ] || {
    echo "profile home expansion: got  $got"
    echo "profile home expansion: want $want"
    fail=1
  }
fi

if [ "$fail" -eq 0 ]; then
  # live probe: initialize + tools/list (line-delimited JSON-RPC), started the way the
  # harnesses start it: a symlinked lean-mcp given the bare profile name.
  probe=$(mktemp)
  bindir=$(mktemp -d)
  trap 'rm -f "$probe"; rm -rf "$bindir"' EXIT
  ln -s "$proxy" "$bindir/lean-mcp"
  {
    printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"guard","version":"0"}}}'
    printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}'
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
  } | timeout 180 "$bindir/lean-mcp" serena-lean >"$probe" 2>/dev/null || true

  tools=$(grep -o '"name":"[a-z_]*"' "$probe" | sort -u | wc -l)
  serena_tools=$(grep -c '"name":"find_symbol"' "$probe" || true)
  blocked=$(grep -c '"name":"initial_instructions"' "$probe" || true)
  [ "$serena_tools" -ge 1 ] || {
    echo "tools/list: find_symbol missing"
    fail=1
  }
  [ "$tools" -ge 8 ] && [ "$tools" -le 10 ] || {
    echo "tools/list: expected ~9 lean tools, got $tools"
    fail=1
  }
  [ "$blocked" -eq 0 ] || {
    echo "tools/list: initial_instructions still exposed"
    fail=1
  }
  [ "$fail" -eq 0 ] && echo "serena-mcp: ok ($tools lean tools)"
fi
exit $fail
