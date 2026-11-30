#!/usr/bin/env bash
# End-to-end check of opencode-multi-edit against a local mock model. Never reaches a real provider:
# a clean environment (env -i), private XDG dirs and config, `provider.use` denied for everything but
# `mock`, and `opencode models` must list only mock/* before any prompt is sent.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
plugin=$(dirname "$here")
opencode=${OPENCODE:-$HOME/.opencode/bin/opencode}
dir=$(mktemp -d "${TMPDIR:-/tmp}/opencode-multi-edit-e2e-XXXXXX")
mkdir -p "$dir"/{cfg,proj,req,xdg/data,xdg/state,xdg/cache}
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')

python3 -I "$here/mock.py" "$port" "$dir/req" >"$dir/mock.log" 2>&1 &
mock=$!
trap 'kill $mock 2>/dev/null || true' EXIT
for _ in $(seq 50); do
  grep -q listening "$dir/mock.log" && break
  sleep 0.1
done

cat >"$dir/cfg/opencode.json" <<JSON
{
  "share": "disabled",
  "model": "mock/claude-mock",
  "policies": [
    { "action": "provider.use", "resource": "*", "effect": "deny" },
    { "action": "provider.use", "resource": "opencode", "effect": "deny" },
    { "action": "provider.use", "resource": "mock", "effect": "allow" }
  ],
  "providers": {
    "mock": {
      "name": "Mock",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:$port/v1", "apiKey": "dummy" },
      "models": {
        "claude-mock": { "name": "claude-mock", "capabilities": { "tools": true } },
        "gpt-5-mock": { "name": "gpt-5-mock", "capabilities": { "tools": true } }
      }
    }
  },
  "permissions": [
    { "action": "*", "resource": "*", "effect": "allow" },
    { "action": "execute", "resource": "*", "effect": "deny" }
  ],
  "plugins": [{ "package": "$plugin" }]
}
JSON
printf 'alpha\r\nbeta\r\ngamma\r\n' >"$dir/proj/target.txt"
git -C "$dir/proj" init -q

oc() {
  (cd "$dir/proj" && env -i HOME="$HOME" PATH="$PATH" TERM=dumb \
    OPENCODE_CONFIG_DIR="$dir/cfg" XDG_DATA_HOME="$dir/xdg/data" \
    XDG_STATE_HOME="$dir/xdg/state" XDG_CACHE_HOME="$dir/xdg/cache" \
    timeout 120 "$opencode" "$@")
}

echo "== models (must be mock/* only)"
oc models --standalone >"$dir/models.out" 2>"$dir/models.err"
cat "$dir/models.out"
if [ ! -s "$dir/models.out" ] || grep -qv '^mock/' "$dir/models.out"; then
  echo "FAIL: a non-mock model is available; refusing to send anything (see $dir/models.out)"
  exit 1
fi

echo "== edit through claude-mock"
oc run --standalone --auto --archived -m mock/claude-mock "EDITME please" >"$dir/run-claude.out" 2>"$dir/run-claude.err"
expected=$(printf 'ALPHA\r\nbeta\r\nGAMMA\r\n' | od -c)
actual=$(od -c <"$dir/proj/target.txt")
[ "$actual" = "$expected" ] || {
  echo "FAIL: target.txt:"
  echo "$actual"
  exit 1
}
echo "target.txt: two edits applied, CRLF kept"
python3 -I "$here/check.py" "$dir/req" claude-mock edit

echo "== stock oldString/newString input survives OpenCode's input repair"
oc run --standalone --auto --archived -m mock/claude-mock "LEGACYEDIT please" >"$dir/run-legacy.out" 2>"$dir/run-legacy.err"
expected=$(printf 'ALPHA\r\nBETA\r\nGAMMA\r\n' | od -c)
actual=$(od -c <"$dir/proj/target.txt")
[ "$actual" = "$expected" ] || {
  echo "FAIL: legacy edit, target.txt:"
  echo "$actual"
  cat "$dir/run-legacy.out"
  exit 1
}
echo "target.txt: legacy edit applied"

echo "== gpt-5-mock gets patch, not edit"
oc run --standalone --auto --archived -m mock/gpt-5-mock "hello" >"$dir/run-gpt.out" 2>"$dir/run-gpt.err"
python3 -I "$here/check.py" "$dir/req" gpt-5-mock patch

if grep -q 'opencode-multi-edit' "$dir"/run-*.err; then
  echo "FAIL: plugin logged:"
  grep 'opencode-multi-edit' "$dir"/run-*.err
  exit 1
fi
echo "PASS ($dir)"
