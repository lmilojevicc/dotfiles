#!/usr/bin/env bash
# Run: bash tests/opencode-commands-sync.sh            (check; Python 3.11+, no installs)
#      bash tests/opencode-commands-sync.sh --write    (regenerate the copies)
#
# pi/prompts/*.md is the single source for prompt templates. OpenCode loads
# commands from opencode/commands/*.md with a different template language, so
# each Pi prompt is copied with its argument syntax translated:
#
#   ${@:-default}, ${ARGUMENTS:-default}  ->  $ARGUMENTS (if empty: default)
#   $@                                    ->  $ARGUMENTS
#   $ARGUMENTS                            ->  kept (same meaning in both)
#
# Everything else fails the guard so the translation is decided by hand
# (Pi's syntax: substituteArgs in pi-coding-agent dist/core/prompt-templates.js;
# OpenCode's: evaluateTemplate in core/src/config/plugin/command.ts):
#
# - Positional `$1`, `$2`, ... and `${N:-default}`: in Pi `$N` is exactly the
#   Nth argument; in OpenCode the highest-numbered placeholder swallows all
#   remaining arguments, and there is no default form. `$0` (always empty in
#   Pi) has no OpenCode meaning.
# - Slices `${@:N}`, `${@:N:L}`: no OpenCode equivalent.
# - !`cmd`: OpenCode runs it as shell and inlines the output; Pi sends it as
#   text. Copying it would silently turn prose into command execution.
# - Frontmatter keys other than `description` and `argument-hint`: OpenCode
#   skips a command whose frontmatter it cannot decode (with only a log
#   warning), and other Pi keys have no checked OpenCode meaning.
#   `argument-hint` is accepted and ignored by OpenCode 2.4.2 (verified live).
#
# Copies are compared as frontmatter plus trimmed body: OpenCode trims the
# template, and the pre-commit formatter puts a blank line after frontmatter.
#
# The guard fails when a Pi prompt has no OpenCode copy, when a copy differs
# from the translated source (edit pi/prompts, then rerun with --write), or
# when opencode/commands holds a command with no Pi source that is not listed
# in OPENCODE_ONLY below.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PYTHON="$(command -v python3)"
[[ -n "$PYTHON" ]] || {
  echo "python3 required"
  exit 1
}

"$PYTHON" - "$ROOT" "${1:-}" <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
write = sys.argv[2] == "--write"
if sys.argv[2] not in ("", "--write"):
    sys.exit(f"unknown argument {sys.argv[2]!r} (expected --write or nothing)")

prompts = root / "pi/prompts"
commands = root / "opencode/commands"

# Commands that exist only in OpenCode (no Pi prompt template behind them).
OPENCODE_ONLY = {"antigravity-login"}

failures = []


ALLOWED_FRONTMATTER = {"description", "argument-hint"}

# Pi placeholder forms with no safe OpenCode translation.
UNTRANSLATABLE = [
    (re.compile(r"\$\{(?:\d+|ARGUMENTS|@)[^}]*\}"), "Pi ${...} form (positional default or slice)"),
    (re.compile(r"\$\d+"), "positional placeholder ($0/$N; OpenCode's last $N takes all remaining args)"),
    (re.compile(r"!`"), "!`...` (OpenCode would execute it as shell)"),
]


def translate(name, text):
    fm = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if fm:
        keys = {m.group(1) for m in re.finditer(r"^([^\s#][^:]*):", fm.group(1), re.M)}
        extra = sorted(keys - ALLOWED_FRONTMATTER)
        if extra:
            failures.append(f"pi/prompts/{name}.md: frontmatter keys {extra} are not allowed "
                            f"(only {sorted(ALLOWED_FRONTMATTER)}); OpenCode may skip the command — "
                            "decide by hand and extend this guard")
            return None
    out = re.sub(r"\$\{(?:@|ARGUMENTS):-([^}]*)\}", lambda m: f"$ARGUMENTS (if empty: {m.group(1)})", text)
    out = re.sub(r"\$@(?![\w{])", "$ARGUMENTS", out)
    bad = False
    for pattern, what in UNTRANSLATABLE:
        found = sorted(set(pattern.findall(out)))
        if found:
            failures.append(f"pi/prompts/{name}.md: {what}: {found} — no automatic OpenCode "
                            "translation; decide by hand and extend translate() in this guard")
            bad = True
    return None if bad else out


def normalize(text):
    """Frontmatter block and trimmed body; layout between them is cosmetic."""
    m = re.match(r"^---\n(.*?)\n---\n(.*)$", text, re.S)
    if not m:
        return (None, text.strip())
    return (m.group(1), m.group(2).strip())


def render(text):
    """Write the shape the pre-commit formatter produces."""
    fm, body = normalize(text)
    return (f"---\n{fm}\n---\n\n" if fm is not None else "") + body + "\n"


sources = {p.stem: p for p in sorted(prompts.glob("*.md"))}
if not sources:
    failures.append("pi/prompts has no *.md prompt templates — path moved?")

for name, src in sources.items():
    expected = translate(name, src.read_text())
    if expected is None:
        continue
    expected = render(expected)
    dst = commands / f"{name}.md"
    if dst.is_symlink():
        failures.append(f"opencode/commands/{name}.md is a symlink; it must be a translated copy")
        continue
    if write:
        if not dst.exists() or normalize(dst.read_text()) != normalize(expected):
            dst.write_text(expected)
            print(f"wrote opencode/commands/{name}.md")
        continue
    if not dst.exists():
        failures.append(f"pi/prompts/{name}.md has no OpenCode command opencode/commands/{name}.md "
                        "(run: bash tests/opencode-commands-sync.sh --write)")
    elif normalize(dst.read_text()) != normalize(expected):
        failures.append(f"opencode/commands/{name}.md is out of sync with pi/prompts/{name}.md "
                        "(edit the Pi prompt, then run: bash tests/opencode-commands-sync.sh --write)")

for dst in sorted(commands.glob("*.md")):
    name = dst.stem
    if name not in sources and name not in OPENCODE_ONLY:
        failures.append(f"opencode/commands/{name}.md has no pi/prompts/{name}.md source; delete it "
                        "or add it to OPENCODE_ONLY in this guard")

if failures:
    print("opencode-commands-sync: FAIL")
    for f in failures:
        print(f"  - {f}")
    sys.exit(1)
print(f"opencode-commands-sync: OK ({len(sources)} Pi prompts mirrored in opencode/commands)")
PY
