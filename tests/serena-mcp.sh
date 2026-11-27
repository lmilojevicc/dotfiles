#!/usr/bin/env bash
# serena-mcp guard: lean-mcp proxy + adapter venv + lean surface verified live.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
profile="$repo/scripts/lean-mcp-profiles/serena-lean.json"
proxy="$repo/scripts/lean-mcp"
venv="$HOME/.local/share/serena-lint-adapter/venv"

fail=0
[ -x "$proxy" ] || {
  echo "lean-mcp proxy missing"
  fail=1
}
[ -f "$profile" ] || {
  echo "profile missing"
  fail=1
}
[ -x "$venv/bin/serena" ] || {
  echo "adapter venv missing (run scripts/serena-lint-bootstrap)"
  fail=1
}
[ -f "$repo/scripts/lean-mcp-profiles/serena-code-intel.yml" ] || {
  echo "lean mode missing"
  fail=1
}

if [ "$fail" -eq 0 ]; then
  # live probe: initialize + tools/list through the proxy (line-delimited JSON-RPC)
  probe=$(mktemp)
  trap 'rm -f "$probe"' EXIT
  {
    printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"guard","version":"0"}}}'
    printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}'
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
  } | timeout 90 "$proxy" "$profile" >"$probe" 2>/dev/null || true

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
