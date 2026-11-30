#!/usr/bin/env bash
# Run: bash tests/opencode-instructions.sh (Python 3.11+; no installs).
#
# Single-source guards for the harness-neutral agent instructions:
# 1. No OpenCode agent embeds agents/orchestrator.md: the orchestrator policy reaches the CLI
#    through the opencode-orchestrator-instructions plugin (which appends it to root sessions,
#    after AGENTS.md) and bb through its agent-instructions plugin. An agent `system` holding the
#    file would replace OpenCode's base prompt instead of appending to it.
# 2. The plugin's default file constant is agents/orchestrator.md under `~/dotfiles`, its entry key
#    is valid, its directory name matches its id (bb removes it with "-<id>"), and the file exists.
# 3. The CLI profile defines no orchestrator agent and no default_agent (the CLI starts on `build`).
# 4. agents/AGENTS.md stays host-neutral: no orchestrator-only blocks (every agent receives it,
#    workers and subagents included).
# 5. The subagent agent files must use V2 frontmatter (permissions list, no
#    deprecated `permission` map or `temperature`).
# 6. No OpenCode agent prompt (subagent files and orchestrator.md) may
#    reference mechanisms that do not exist inside OpenCode (intercom, herdr,
#    pi-subagents, workflowz, Pi paths or env vars, live supervisor contact).
#    The allowed "supervisor" mentions are the negations that tell the model no
#    such channel exists.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PYTHON="$(command -v python3)"
[[ -n "$PYTHON" ]] || {
  echo "python3 required"
  exit 1
}

"$PYTHON" - "$ROOT" <<'PY'
import json
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
failures = []


def check(ok, message):
    if not ok:
        failures.append(message)


def strip_comments(text):
    out, i, in_str = [], 0, False
    while i < len(text):
        c = text[i]
        if in_str:
            out.append(c)
            if c == "\\":
                out.append(text[i + 1])
                i += 2
                continue
            in_str = c != '"'
        elif c == '"':
            in_str = True
            out.append(c)
        elif text.startswith("//", i):
            while i < len(text) and text[i] != "\n":
                i += 1
            continue
        else:
            out.append(c)
        i += 1
    return "".join(out)


orchestrator = root / "agents/orchestrator.md"
agents_md = root / "agents/AGENTS.md"
plugin_dir = root / "opencode/plugins/opencode-orchestrator-instructions"
plugin = plugin_dir / "index.ts"
lib = plugin_dir / "lib.ts"
cli = root / "opencode/opencode.jsonc"
bb = root / "opencode/bb/opencode.jsonc"

# 1. No profile may embed orchestrator.md in an agent system prompt.
for profile in (cli, bb):
    text = strip_comments(profile.read_text())
    check("orchestrator.md" not in text,
          f"{profile.relative_to(root)} names orchestrator.md — the file is appended by the "
          "instructions plugin (CLI) or bb's agent-instructions plugin, never an agent `system`")
for agent in sorted((root / "opencode/agents").glob("*.md")):
    check("orchestrator.md" not in agent.read_text(),
          f"{agent.relative_to(root)} names orchestrator.md — orchestrator policy is not a subagent prompt")

# 2. The plugin reads one file and one valid entry key.
check(plugin.exists() and lib.exists(), "opencode-orchestrator-instructions is missing index.ts or lib.ts")
if plugin.exists() and lib.exists():
    lib_text = lib.read_text()
    check('id: "opencode-orchestrator-instructions"' in plugin.read_text(),
          "opencode-orchestrator-instructions: plugin id must equal its directory name (bb removes it with \"-<id>\")")
    check('join(home, "dotfiles", "agents", "orchestrator.md")' in lib_text,
          "opencode-orchestrator-instructions: default file must be ~/dotfiles/agents/orchestrator.md")
    key = re.search(r'ENTRY_KEY\s*=\s*"([^"]+)"', lib_text)
    check(key is not None, "opencode-orchestrator-instructions: ENTRY_KEY is missing")
    if key:
        check(re.fullmatch(r"[a-z0-9][a-z0-9._-]*", key.group(1)) is not None,
              f"opencode-orchestrator-instructions: entry key {key.group(1)!r} is not a valid OpenCode key")
check(orchestrator.exists() and orchestrator.read_text().strip() != "",
      "agents/orchestrator.md is missing or blank")

# 3. The CLI starts on build: no agent replaces its prompt, no default_agent.
cli_text = strip_comments(cli.read_text())
check(re.search(r'"omni"\s*:', cli_text) is None, "opencode.jsonc defines omni — the CLI starts on build")
check(re.search(r'"default_agent"\s*:', cli_text) is None,
      "opencode.jsonc sets default_agent — the CLI starts on build")
check('"system"' not in cli_text, "opencode.jsonc sets an agent `system` — the base prompt must stay OpenCode's")
try:
    cli_data = json.loads(re.sub(r",(\s*[}\]])", r"\1", cli_text))
except ValueError as error:
    cli_data = None
    check(False, f"opencode.jsonc does not parse: {error}")
if cli_data is not None:
    for agent, config in (cli_data.get("agents") or {}).items():
        if config.get("disabled"):
            continue
        check("system" not in config, f"opencode.jsonc agents.{agent} sets `system` — the base prompt must stay OpenCode's")

# 4. The shared file stays free of orchestrator-only blocks. Pi's shared
#    precedence rule names the orchestrator's authorized brief, which applies to
#    subagents as well, so the check targets self-identification and
#    orchestrator-only sections, not the word "orchestrator".
shared = agents_md.read_text().lower()
for marker in ("you are the main orchestrator", "## release", "general workflow"):
    check(marker not in shared, f"agents/AGENTS.md mentions {marker!r} — "
          "orchestrator-only rules belong in agents/orchestrator.md, not the shared file")

# 5. Subagent files use V2 frontmatter.
for p in sorted((root / "opencode/agents").glob("*.md")):
    t = p.read_text()
    fm = re.match(r"^---\n(.*?)\n---\n", t, re.S)
    check(fm is not None, f"{p.name}: no frontmatter block found")
    if not fm:
        continue
    body = fm.group(1)
    check("permissions:" in body, f"{p.name}: missing V2 `permissions:` list")
    check("permission:" not in body, f"{p.name}: deprecated V1 `permission:` map present")
    check("temperature:" not in body, f"{p.name}: deprecated V1 `temperature:` present (V2 "
          "per-agent request overlays are not sent by the runner)")

FORBIDDEN = [
    "intercom",
    "herdr",
    "pi-subagents",
    "~/.pi",
    "PI_SUBAGENT",
    "PI_AGENT",
    "workflowz",
    "fork-workflows",
    "codemode",
    "prompt_cache",
    "agent-policy",
    "wake me",
    "signal me",
    "contact the supervisor",
    "message the supervisor",
    "ask the supervisor",
    "notify the supervisor",
    "wait for the supervisor",
]

# 6. Agent bodies stay inside OpenCode's world.
for p in [*sorted((root / "opencode/agents").glob("*.md")), orchestrator]:
    body = p.read_text()
    low = body.lower()
    for token in FORBIDDEN:
        check(token not in low, f"{p.name}: references {token!r}, which does not exist "
              "inside OpenCode — rewrite the line for OpenCode's task-subagent world")

if failures:
    print("opencode-instructions: FAIL")
    for f in failures:
        print(f"  - {f}")
    sys.exit(1)
print("opencode-instructions: OK (orchestrator.md appended by the plugin, no agent `system`, "
      "CLI starts on build, AGENTS.md host-neutral, subagents on V2)")
PY
