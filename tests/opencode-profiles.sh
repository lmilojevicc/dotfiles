#!/usr/bin/env bash
# Run: bash tests/opencode-profiles.sh (Python 3.11+; no installs).
#
# Layout guard for the two OpenCode profiles (same split as Pi's settings.json / bb/settings.json):
# - CLI profile ~/.config/opencode    = opencode/opencode.json + opencode/opencode.jsonc
# - bb profile  ~/.config/opencode-bb = opencode/opencode.json + opencode/bb/opencode.jsonc
# OpenCode loads opencode.json then opencode.jsonc from one config dir and concatenates their
# permissions in that order, so the shared base must stay profile-neutral:
# 1. opencode/opencode.json is plain JSON, opens with the catch-all allow, and defines no agents and
#    no default_agent (those are per profile).
# 2. Neither profile defines omni and neither sets default_agent: the CLI and bb both start on the
#    built-in `build` agent, and the orchestrator text is appended, not an agent system prompt.
# 4. The shared permission list is pinned: exactly one catch-all allow (first), every carve-out allow
#    after the last deny of its action, and a sha256 of the whole list (edit SHARED_RULES_SHA256 when you
#    change a rule on purpose: `bash tests/opencode-profiles.sh --print-hash`).
# 5. Profile opencode.jsonc files and agent frontmatter (opencode/agents/*.md) add only deny rules: both land
#    after the shared base, so an allow there would re-open a shared secret deny.
# 3. dotty.toml links the shared base into both profiles, each profile's own jsonc, and every
#    directory the bb profile needs (OPENCODE_CONFIG_DIR replaces the global config dir).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PYTHON="$(command -v python3)"
[[ -n "$PYTHON" ]] || {
  echo "python3 required"
  exit 1
}

"$PYTHON" - "$ROOT" "${1:-}" <<'PY'
import hashlib
import json
import pathlib
import re
import sys
import tomllib

root = pathlib.Path(sys.argv[1])
failures = []
SHARED_RULES_SHA256 = "fef02cbd761c74b2a41c67d8cd148c95887c423ef2ac2815be98cfc5efa852e2"
CATCH_ALL = {"action": "*", "resource": "*", "effect": "allow"}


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


def rules_hash(rules):
    return hashlib.sha256(json.dumps(rules, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def check(ok, message):
    if not ok:
        failures.append(message)


# 1. Shared base.
try:
    shared = json.loads((root / "opencode/opencode.json").read_text())
except (OSError, ValueError) as error:
    shared = None
    check(False, f"opencode/opencode.json does not parse as plain JSON: {error}")
if shared is not None:
    check("agents" not in shared, "opencode/opencode.json defines agents — they are per profile "
          "(CLI: opencode/opencode.jsonc, bb: opencode/bb/opencode.jsonc)")
    check("default_agent" not in shared, "opencode/opencode.json sets default_agent — per profile only")
    perms = shared.get("permissions") or []
    check(bool(perms) and perms[0] == {"action": "*", "resource": "*", "effect": "allow"},
          "opencode/opencode.json: permissions must open with the catch-all allow")
    check(any(r.get("effect") == "deny" for r in perms),
          "opencode/opencode.json: the shared secret denies are missing")
    if len(sys.argv) > 2 and sys.argv[2] == "--print-hash":
        print(rules_hash(perms))
        sys.exit(0)
    # 4. Pin the secret rules.
    check(sum(r == CATCH_ALL for r in perms) == 1, "opencode/opencode.json: the catch-all allow must appear exactly once")
    for i, rule in enumerate(perms[1:], start=1):
        if rule.get("effect") != "allow":
            continue
        last_deny = max((j for j, r in enumerate(perms) if r.get("effect") == "deny" and r.get("action") == rule.get("action")), default=-1)
        check(i > last_deny, f"opencode/opencode.json: carve-out allow #{i} {rule} comes before the last `{rule.get('action')}` deny (#{last_deny})")
    check(rules_hash(perms) == SHARED_RULES_SHA256,
          "opencode/opencode.json: the shared permission list changed — review it, then update SHARED_RULES_SHA256 "
          "(bash tests/opencode-profiles.sh --print-hash)")

# 5. Profiles and agents only add denies. OpenCode appends profile and per-agent rules after the
#    shared list, so any allow/ask there would re-open a secret deny (last match wins). Both the V2
#    `permissions` list and the V1 `permission` map (still read: core/src/config/normalize.ts) count.
def v2_violations(rules, where):
    if not isinstance(rules, list):
        return [f"{where}: `permissions` must be a list of rules, found {type(rules).__name__}"]
    return [f"{where}: may only deny, found {rule}" for rule in rules
            if not isinstance(rule, dict) or rule.get("effect") != "deny"]


def v1_violations(value, where):
    # V1 maps action -> "allow"|"ask"|"deny" or action -> {pattern: effect}; only deny is accepted.
    if isinstance(value, dict):
        return [v for key, sub in value.items() for v in v1_violations(sub, f"{where}.{key}")]
    return [] if value == "deny" else [f"{where}: V1 permission value may only be deny, found {value!r}"]


if shared is not None:
    check("permission" not in shared, "opencode/opencode.json: V1 `permission` map present — use `permissions`")
for profile in ("opencode/opencode.jsonc", "opencode/bb/opencode.jsonc"):
    path = root / profile
    if not path.exists():
        continue
    data = jsonc(path)
    scopes = [(profile, data)] + [(f"{profile} agents.{aid}", agent) for aid, agent in (data.get("agents") or {}).items()
                                  if isinstance(agent, dict)]
    for where, scope in scopes:
        if "permissions" in scope:
            failures.extend(v2_violations(scope["permissions"], f"{where} permissions"))
        if "permission" in scope:
            failures.extend(v1_violations(scope["permission"], f"{where} permission"))

# Agent frontmatter: no YAML parser in the stdlib, so parse conservatively and fail closed. Every
# line of a `permissions:`/`permission:` block (the key line plus its indented continuation) must
# carry no allow/ask token, quoted or not, and every V2 rule must name `effect: deny`.
TOKEN = re.compile(r"""(?<![\w-])["']?(allow|ask)["']?(?![\w-])""", re.I)
for agent in sorted((root / "opencode/agents").glob("*.md")):
    rel = agent.relative_to(root)
    text = agent.read_text()
    fm = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if not fm:
        continue
    lines = fm.group(1).splitlines()
    i = 0
    while i < len(lines):
        head = re.match(r"^(\s*)(permissions?)\s*:(.*)$", lines[i])
        if not head:
            i += 1
            continue
        indent, key = len(head.group(1)), head.group(2)
        block = [head.group(3)]
        i += 1
        while i < len(lines) and (not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip()) > indent
                                  or lines[i].lstrip().startswith("- ")):
            block.append(lines[i])
            i += 1
        body = "\n".join(block)
        for match in TOKEN.finditer(body):
            failures.append(f"{rel}: `{key}` block contains {match.group(0)!r} — agent rules may only deny")
        if key == "permission":
            failures.append(f"{rel}: deprecated V1 `permission:` map — use a V2 `permissions:` list of denies")
        for item in re.findall(r"\{[^}]*\}", body):
            effect = re.search(r"""effect\s*:\s*["']?([\w-]+)""", item)
            if not effect or effect.group(1).lower() != "deny":
                failures.append(f"{rel}: frontmatter rule {item.strip()} must have effect: deny")

# 2. Neither profile defines omni or a default agent.
for profile in ("opencode/opencode.jsonc", "opencode/bb/opencode.jsonc"):
    path = root / profile
    if not path.exists():
        continue
    data = jsonc(path)
    check("omni" not in (data.get("agents") or {}), f"{profile} defines omni — both profiles start on build")
    check("default_agent" not in data, f"{profile} sets default_agent — both profiles start on build")

# 3. dotty links.
dotty = tomllib.loads((root / "dotty.toml").read_text())
links = {
    (pkg, link["source"], link["target"])
    for pkg in ("opencode", "agents")
    for link in dotty["packages"][pkg]["links"]
}
want = [
    ("opencode", "opencode.json", "~/.config/opencode/opencode.json"),
    ("opencode", "opencode.jsonc", "~/.config/opencode/opencode.jsonc"),
    ("opencode", "opencode.json", "~/.config/opencode-bb/opencode.json"),
    ("opencode", "bb/opencode.jsonc", "~/.config/opencode-bb/opencode.jsonc"),
    ("opencode", "agents", "~/.config/opencode-bb/agents"),
    ("opencode", "plugins", "~/.config/opencode-bb/plugins"),
    ("opencode", "commands", "~/.config/opencode-bb/commands"),
    ("agents", "AGENTS.md", "~/.config/opencode/AGENTS.md"),
    ("agents", "AGENTS.md", "~/.config/opencode-bb/AGENTS.md"),
]
for item in want:
    check(item in links, f"dotty.toml [packages.{item[0]}]: missing link {item[1]} -> {item[2]}")
for pkg, source, target in links:
    if target.startswith("~/.config/opencode"):
        check((root / pkg / source).exists(), f"dotty.toml links missing source {pkg}/{source}")
check(not any(t == "~/.config/opencode-bb/opencode.jsonc" and s == "opencode.jsonc" for _, s, t in links),
      "dotty.toml links the CLI opencode.jsonc into the bb profile")

if failures:
    print("opencode-profiles: FAIL")
    for f in failures:
        print(f"  - {f}")
    sys.exit(1)
print("opencode-profiles: OK (shared opencode.json + per-profile opencode.jsonc, both start on build)")
PY
