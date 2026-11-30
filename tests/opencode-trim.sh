#!/usr/bin/env bash
# Run: bash tests/opencode-trim.sh (Python 3.11+; no installs).
#
# Guards the Pi-parity trim of OpenCode's tool surface without a live request. Each profile is
# merged the way OpenCode v2.4.2 merges one config dir (opencode.json, then opencode.jsonc:
# permissions concatenate, last match wins; plugin entries concatenate) and checked:
# 1. Both profiles: `execute` is wholly denied (no Code Mode guide/tool), and the web, image,
#    video and MCP-resource tool plugins are removed with "-<plugin id>" entries.
# 2. CLI keeps the `opencode.tools` plugin (worktree tools) and denies its session/models tools by
#    their namespaced names (`opencode_<tool>`; bare names do not match on 2.4.2).
# 3. bb removes the whole `opencode.tools` plugin (bb owns worktrees).
# 4. Both profiles disable the built-in explore/general subagents and keep build/plan; neither
#    defines the removed `omni` orchestrator agent.
# 5. Nothing hides edit/write/patch wholesale (GPT models keep OpenCode's name-based `patch`) or
#    the tools the trim keeps, including the codemode `code` tool (a plugin tool in both profiles).
# 7. Every directory under opencode/plugins/ (auto-loaded in both profiles) is listed as BOTH or
#    CLI_ONLY; bb removes each CLI_ONLY plugin by id (= directory name) and the CLI keeps it.
# 6. No agent prompt or frontmatter (opencode/agents/*.md, agents/orchestrator.md) names a removed tool.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PYTHON="$(command -v python3)"
[[ -n "$PYTHON" ]] || {
  echo "python3 required"
  exit 1
}

"$PYTHON" - "$ROOT" <<'PY'
import fnmatch
import json
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
failures = []


def check(ok, message):
    if not ok:
        failures.append(message)


# Local plugins are auto-loaded from plugins/ in both profiles; a new one must be classified here.
BOTH_PLUGINS = {
    "opencode-secrets",
    "opencode-fff",
    "opencode-cliproxy",
    "opencode-antigravity-search",
    "opencode-model-blacklist",
    "opencode-multi-edit",
    "opencode-codemode",
}
# opencode-orchestrator-instructions: bb's agent-instructions plugin already appends the same file.
CLI_ONLY_PLUGINS = {"opencode-workflow", "opencode-orchestrator-instructions"}
plugin_dirs = {d.name for d in (root / "opencode/plugins").iterdir() if d.is_dir()}
for plugin in sorted(plugin_dirs - BOTH_PLUGINS - CLI_ONLY_PLUGINS):
    check(False, f"plugins/{plugin} is not classified as BOTH_PLUGINS or CLI_ONLY_PLUGINS in this test")
for plugin in sorted((BOTH_PLUGINS | CLI_ONLY_PLUGINS) - plugin_dirs):
    check(False, f"plugins/{plugin} is listed in this test but has no directory")


def jsonc(path):
    """Parse JSONC: drop // comments outside strings, then trailing commas."""
    src, out, i, in_str = path.read_text(), [], 0, False
    while i < len(src):
        c = src[i]
        if in_str:
            out.append(c)
            if c == "\\":
                out.append(src[i + 1])
                i += 2
                continue
            in_str = c != '"'
        elif c == '"':
            in_str = True
            out.append(c)
        elif src.startswith("//", i):
            while i < len(src) and src[i] != "\n":
                i += 1
            continue
        else:
            out.append(c)
        i += 1
    return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)))


def wholly_denied(action, rules):
    # Mirrors OpenCode's Tool.whollyDisabled: last rule whose action pattern matches decides.
    rule = next((r for r in reversed(rules) if fnmatch.fnmatchcase(action, r["action"])), None)
    return rule is not None and rule["resource"] == "*" and rule["effect"] == "deny"


shared = jsonc(root / "opencode/opencode.json")
profiles = {
    "cli": jsonc(root / "opencode/opencode.jsonc"),
    "bb": jsonc(root / "opencode/bb/opencode.jsonc"),
}

SHARED_REMOVED = [
    "opencode.tool.websearch",
    "opencode.tool.webfetch",
    "opencode.tool.image-generate",
    "opencode.tool.video-generate",
    "opencode.tools.mcp-resources",
    "opencode.tool.automation",
    "opencode.tools.mcp-events",
]
CLI_DENIED = ["opencode_session_rename", "opencode_session_move", "opencode_models"]
WORKTREE = ["opencode_worktree_create", "opencode_worktree_list", "opencode_worktree_remove"]
KEPT = ["read", "shell", "edit", "write", "patch", "grep", "glob", "skill", "question", "subagent", "code"]

for name, profile in profiles.items():
    rules = (shared.get("permissions") or []) + (profile.get("permissions") or [])
    plugins = (shared.get("plugins") or []) + (profile.get("plugins") or [])
    removed = {p[1:] for p in plugins if isinstance(p, str) and p.startswith("-")}
    agents = {**(shared.get("agents") or {}), **(profile.get("agents") or {})}

    # 1. Code Mode off, shared plugin removals present.
    check(wholly_denied("execute", rules), f"{name}: `execute` is not wholly denied (Code Mode guide returns)")
    for plugin in SHARED_REMOVED:
        check(plugin in removed, f"{name}: built-in plugin {plugin} is not removed")
    check("opencode.prompt.identity" not in removed, f"{name}: opencode.prompt.identity must not be removed")

    # 5. Kept tools stay reachable.
    for tool in KEPT:
        check(not wholly_denied(tool, rules), f"{name}: kept tool `{tool}` is wholly denied")
    for plugin in ("opencode.tool.edit", "opencode.tool.write", "opencode.tool.patch", "opencode.tool.read",
                   "opencode.tool.shell", "opencode.tool.grep", "opencode.tool.glob", "opencode.tool.skill",
                   "opencode.tool.question", "opencode.tool.subagent"):
        check(plugin not in removed, f"{name}: kept tool plugin {plugin} is removed")

    # 4. Built-in subagents. Neither profile defines the removed `omni` orchestrator agent.
    check("omni" not in agents, f"{name}: agents.omni is back — the CLI starts on build now")
    for agent in ("explore", "general"):
        check((agents.get(agent) or {}).get("disabled") is True, f"{name}: agents.{agent}.disabled is not true")
    for agent in ("build", "plan"):
        check(not (agents.get(agent) or {}).get("disabled"), f"{name}: agents.{agent} must stay enabled")

    if name == "cli":
        # 2. CLI keeps opencode.tools (worktrees) but hides session/models tools.
        check("opencode.tools" not in removed, "cli: opencode.tools is removed — the CLI keeps worktree tools")
        for tool in CLI_DENIED:
            check(wholly_denied(tool, rules), f"cli: `{tool}` is not wholly denied")
        for tool in WORKTREE:
            check(not wholly_denied(tool, rules), f"cli: worktree tool `{tool}` is denied")
    else:
        # 3. bb drops the whole opencode.tools plugin.
        check("opencode.tools" in removed, "bb: opencode.tools is not removed — bb owns worktrees")
    # 7. Local plugins: CLI-only ones are removed by id in bb; the rest load in both profiles.
    for plugin in CLI_ONLY_PLUGINS:
        if name == "bb":
            check(plugin in removed, f"bb: {plugin} is not removed — it is CLI-only")
        else:
            check(plugin not in removed, f"cli: {plugin} is removed — the CLI profile uses it")
    for plugin in BOTH_PLUGINS:
        check(plugin not in removed, f"{name}: {plugin} is removed — it is meant for both profiles")

# 6. Agent prompts must not reference removed tools.
REMOVED_TOOLS = ["websearch", "webfetch", "execute", "task", "experimental_image_generate", "generate_image",
                 "generate_video", "list_mcp_resources", "read_mcp_resource"]
# Not English words, so any bare mention ("Use websearch ...") counts too.
BARE_WORD_TOOLS = ["websearch", "webfetch"]
prompts = sorted((root / "opencode" / "agents").glob("*.md")) + [root / "agents" / "orchestrator.md"]
for prompt in prompts:
    text = prompt.read_text()
    for tool in REMOVED_TOOLS:
        # Tool names as code (`tool`, `tool(`) or as a permission action; plain prose ("execute it") is fine.
        # English words (execute, task) count only as code (`tool`, `tool(`) or as a permission action;
        # the others count as any bare word.
        pattern = rf"`{re.escape(tool)}[`(]|action:\s*[\"']?{re.escape(tool)}\b"
        if tool in BARE_WORD_TOOLS:
            pattern = rf"(?<![\w-]){re.escape(tool)}(?![\w-])"
        if re.search(pattern, text, re.I if tool in BARE_WORD_TOOLS else 0):
            failures.append(f"{prompt.relative_to(root)}: names removed tool `{tool}`")

if failures:
    print("opencode-trim: FAIL")
    for f in failures:
        print(f"  - {f}")
    sys.exit(1)
print("opencode-trim: OK (execute denied, web/image/video/mcp-resource plugins removed, "
      "CLI keeps worktree tools, bb drops opencode.tools, explore/general disabled, agent prompts clean)")
PY
