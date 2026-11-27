# opencode-antigravity-search

`google_search` for OpenCode (v2): Google Search grounding via the Antigravity
backend, as a native tool.

The engine and standalone OAuth are **shared** with the Claude Code plugin
`claude/antigravity-search/lib` (ported from `pi-antigravity` v0.15.0, MIT) —
one implementation, one login, one credential store for both harnesses. The
plugin itself never touches Pi state.

## Setup

```bash
bun install --backend=copyfile   # in this plugin dir (types only; no runtime deps)
node ~/dotfiles/claude/antigravity-search/scripts/login.mjs   # once, shared with Claude Code
```

The plugin is registered in `opencode/opencode.jsonc` under `plugins`.

## In-app login

`/antigravity-login` (global command, `opencode/commands/antigravity-login.md`) shows
the current login state and, when needed, has the agent run the login script with a
5-minute Bash timeout for the browser OAuth wait. On a headless machine it uses
`--paste` mode. Re-running when already signed in is a no-op unless "force" is
appended. There is deliberately no other login path in OpenCode — no credential
copying from Pi or anywhere else.

## Login and credentials

- `~/.local/state/antigravity-search/auth.json` (0600, atomic writes), override
  with `ANTIGRAVITY_SEARCH_AUTH_FILE`; read/edit of that path is denied to the
  agent's file tools in both harnesses' path policies.
- `scripts/login.mjs` in the Claude plugin dir handles
  `login` / `--paste` (headless) / `--status` / `--logout`; tokens auto-refresh.

## Tests

```bash
bun test tests/
```

Offline: registration, options, and the no-credentials error path. The real-API
paths are covered by the shared engine's suite
(`node --test` in `claude/antigravity-search/tests`).
