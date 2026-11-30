#!/usr/bin/env bash
# bash tests/service-restart.sh
# Fake launchctl/brew, a throwaway LaunchAgents dir and state dir; no real
# service is touched.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/service-restart"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

export HOME="$TMP/home"
AGENTS="$TMP/agents"
STATE="$TMP/state"
CALLS="$TMP/calls"
export CALLS
RUNNING="$TMP/running"
export RUNNING
LINGER="$TMP/linger"
export LINGER
FAIL_ONCE="$TMP/fail-once"
export FAIL_ONCE
BIN="$HOME/bin"
mkdir -p "$AGENTS" "$BIN" "$HOME/versions/v1" "$HOME/versions/v2" "$TMP/bin"
: >"$CALLS"
: >"$RUNNING"

export PATH="$TMP/bin:$BIN:/usr/bin:/bin:/opt/homebrew/bin"
export SERVICE_RESTART_AGENTS_DIR="$AGENTS"
export SERVICE_RESTART_STATE_DIR="$STATE"

cat >"$TMP/bin/launchctl" <<'EOF'
#!/usr/bin/env bash
case ${1:-} in
  print)
    label=${2##*/}
    # A real bootout keeps reporting the job for a moment before it disappears.
    if [[ -f $LINGER/$label ]]; then
      printf 'state = running\n'
      rm -f "$LINGER/$label"
      exit 0
    fi
    grep -qx "$label" "$RUNNING" || exit 1
    printf 'state = running\n'
    ;;
  bootout)
    label=${2##*/}
    printf 'bootout %s\n' "$label" >>"$CALLS"
    grep -vx "$label" "$RUNNING" >"$RUNNING.tmp" || true
    mv "$RUNNING.tmp" "$RUNNING"
    mkdir -p "$LINGER"
    : >"$LINGER/$label"
    ;;
  bootstrap)
    label=$(basename "${3:-}" .plist)
    printf 'bootstrap %s\n' "${3:-}" >>"$CALLS"
    # Fail once with launchd's EIO to prove the retry loop.
    if [[ -f $FAIL_ONCE ]] && grep -qx "$label" "$FAIL_ONCE"; then
      grep -vx "$label" "$FAIL_ONCE" >"$FAIL_ONCE.tmp" || true
      mv "$FAIL_ONCE.tmp" "$FAIL_ONCE"
      echo 'Bootstrap failed: 5: Input/output error' >&2
      exit 5
    fi
    printf '%s\n' "$label" >>"$RUNNING"
    ;;
  *) exit 1 ;;
esac
EOF

cat >"$TMP/bin/brew" <<'EOF'
#!/usr/bin/env bash
if [[ ${1:-} == services && ${2:-} == list ]]; then
  cat <<'JSON'
[{"name":"alpha","service_name":"homebrew.mxcl.alpha","running":true}]
JSON
  exit 0
fi
if [[ ${1:-} == services && ${2:-} == restart ]]; then
  printf 'brew services restart %s\n' "$3" >>"$CALLS"
  exit 0
fi
exit 0
EOF
chmod +x "$TMP/bin/launchctl" "$TMP/bin/brew"

write_plist() { # file label program args...
  local file=$1 label=$2 program=$3
  shift 3
  {
    cat <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$label</string>
	<key>ProgramArguments</key>
	<array>
		<string>$program</string>
XML
    for arg in "$@"; do
      printf '\t\t<string>%s</string>\n' "$arg"
    done
    cat <<'XML'
	</array>
</dict>
</plist>
XML
  } >"$AGENTS/$file"
}

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# alpha: brew service, binary reached through a movable symlink.
printf 'v1\n' >"$HOME/versions/v1/alpha"
printf 'v2\n' >"$HOME/versions/v2/alpha"
ln -s "$HOME/versions/v1/alpha" "$BIN/alpha"
write_plist homebrew.mxcl.alpha.plist homebrew.mxcl.alpha "$BIN/alpha"

# beta: hand-written agent, restarted when its plist is rewritten.
printf 'x\n' >"$BIN/beta"
write_plist local.beta.plist local.beta "$BIN/beta" "--flag"

# gamma: stopped service that also changes; must stay stopped.
printf 'y\n' >"$BIN/gamma"
write_plist local.gamma.plist local.gamma "$BIN/gamma"

printf '%s\n' homebrew.mxcl.alpha local.beta >>"$RUNNING"

# 1. First run records a baseline and restarts nothing.
bash "$SCRIPT" --quiet || fail "baseline run exited nonzero"
[[ ! -s $CALLS ]] || fail "baseline run restarted something: $(cat "$CALLS")"
[[ $(wc -l <"$STATE/state.tsv") -eq 3 ]] || fail "state file does not list 3 services"

# 2. Nothing changed: nothing restarts.
bash "$SCRIPT" --quiet || fail "no-op run exited nonzero"
[[ ! -s $CALLS ]] || fail "no-op run restarted something: $(cat "$CALLS")"

# 3. A brew upgrade swaps the symlink target: brew's own restart path.
ln -sfn "$HOME/versions/v2/alpha" "$BIN/alpha"
bash "$SCRIPT" --quiet || fail "alpha run exited nonzero"
grep -qx 'brew services restart alpha' "$CALLS" || fail "alpha not restarted through brew services"

# 4. A rewritten plist restarts the hand-written agent through launchctl, and a
#    first bootstrap that answers EIO is retried instead of reported as failure.
: >"$CALLS"
printf 'local.beta\n' >"$FAIL_ONCE"
write_plist local.beta.plist local.beta "$BIN/beta" "--flag" "--new"
bash "$SCRIPT" --quiet 2>/dev/null || fail "beta run exited nonzero"
grep -qx 'bootout local.beta' "$CALLS" || fail "beta not booted out"
[[ $(grep -c 'bootstrap ' "$CALLS") -eq 2 ]] || fail "bootstrap was not retried after EIO"
grep -q alpha "$CALLS" && fail "unchanged brew service was restarted"

# 5. A stopped service that changed is neither started nor restarted.
: >"$CALLS"
write_plist local.gamma.plist local.gamma "$BIN/gamma" "--changed"
bash "$SCRIPT" --quiet || fail "gamma run exited nonzero"
grep -q gamma "$CALLS" && fail "stopped service was restarted: $(cat "$CALLS")"

# 6. --all restarts every running service, still leaving stopped ones alone.
: >"$CALLS"
bash "$SCRIPT" --all --quiet || fail "--all run exited nonzero"
grep -qx 'brew services restart alpha' "$CALLS" || fail "--all did not restart alpha"
grep -qx 'bootout local.beta' "$CALLS" || fail "--all did not restart beta"
grep -q gamma "$CALLS" && fail "--all restarted a stopped service"

# 7. --dry-run reports without calling anything or moving state.
: >"$CALLS"
before=$(shasum -a 256 "$STATE/state.tsv")
ln -sfn "$HOME/versions/v1/alpha" "$BIN/alpha"
out=$(bash "$SCRIPT" --dry-run)
[[ $out == *"would restart homebrew.mxcl.alpha"* ]] || fail "dry-run did not report alpha: $out"
[[ ! -s $CALLS ]] || fail "dry-run called something: $(cat "$CALLS")"
[[ $(shasum -a 256 "$STATE/state.tsv") == "$before" ]] || fail "dry-run changed state"

# 8. Directory mtimes in arguments (HOME, TMPDIR) are not service identity:
#    creating files there must not restart anything.
printf 'z\n' >"$BIN/delta"
write_plist local.delta.plist local.delta "$BIN/delta" "HOME=$HOME" "TMPDIR=$HOME"
printf '%s\n' local.delta >>"$RUNNING"
bash "$SCRIPT" --quiet || fail "delta baseline run exited nonzero"
: >"$CALLS"
mkdir -p "$HOME/churn" && printf 'q\n' >"$HOME/churn/file"
bash "$SCRIPT" --quiet || fail "delta churn run exited nonzero"
grep -q delta "$CALLS" && fail "directory mtime restarted a service: $(cat "$CALLS")"

# 9. A changed regular file the plist points at does restart it in place.
: >"$CALLS"
printf 'z2\n' >"$BIN/delta"
bash "$SCRIPT" --quiet || fail "delta change run exited nonzero"
grep -qx 'bootout local.delta' "$CALLS" || fail "changed binary did not restart the service"

echo "ok"
