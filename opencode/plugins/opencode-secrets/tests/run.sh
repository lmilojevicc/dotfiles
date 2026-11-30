#!/usr/bin/env bash
# Runs the opencode-secrets tests with a fake HOME.
#
# Why a wrapper: the plugin resolves its state dir (placeholder key, learned
# file) from `os.homedir()` at module load, and Bun reads HOME once at process
# start. A test that sets `process.env.HOME` itself would therefore still read
# and write the real `~/.local/share/opencode`, so the sandboxed HOME has to be
# in this process's environment. `tests/bridge.test.ts` refuses to run when HOME
# is not the temp dir this script creates.
#
# usage: bash tests/run.sh        (or `bun run test` in the plugin dir)
set -euo pipefail

plugin=$(cd "$(dirname "$0")/.." && pwd)
root=$(mktemp -d /tmp/opencode-secrets-test.XXXXXX)
mkdir -p "$root/home" "$root/xdg/data" "$root/xdg/state" "$root/xdg/cache"
cleanup() { rm -rf "$root"; }
trap cleanup EXIT

cd "$plugin"
OPENCODE_SECRETS_TEST_ROOT="$root" \
  HOME="$root/home" \
  XDG_DATA_HOME="$root/xdg/data" \
  XDG_STATE_HOME="$root/xdg/state" \
  XDG_CACHE_HOME="$root/xdg/cache" \
  bun test tests/
