# antigravity-search

A Claude Code plugin exposing a `google_search` tool (`mcp__antigravity-search__google_search`)
backed by Google Search grounding through the Antigravity backend — the same
search the Pi `pi-antigravity` extension provides, reimplemented standalone.

Standalone by design: it has its **own OAuth login and token store** and never
reads anything under `~/.pi/agent` or any other Pi state.

The engine (`lib/search.mjs`) and OAuth (`lib/auth.mjs`) are shared with the
OpenCode counterpart `opencode/plugins/opencode-antigravity-search` — one
implementation, one login, one credential store for both harnesses.

Behavior ported from `pi-antigravity` v0.15.0 (MIT,
https://github.com/Rahularya01/pi-antigravity); see `LICENSE` for attribution.

## What the tool does

- Posts the query to `{daily-,}cloudcode-pa.googleapis.com/v1internal:generateContent`
  with `googleSearch` (+ `urlContext` when URLs are passed) and a model fallback
  chain: `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → `gemini-3-flash`.
- Parses `groundingMetadata` and renders a compact evidence brief: synthesized
  text with inline `[n] [label](url)` citations at the claims Google marks as
  supported, a `### Sources` list, and the queries Google executed.
- Enriches every source: resolves the opaque
  `vertexaisearch.cloud.google.com/grounding-api-redirect/...` wrapper to the real
  URL and fetches the page title, with private-address filtering (loopback,
  link-local, metadata, ULA) on every hop. `ANTIGRAVITY_NO_SOURCE_ENRICH=1` skips it.

## Layout

| Path                         | What                                                              |
| ---------------------------- | ----------------------------------------------------------------- |
| `.claude-plugin/plugin.json` | Plugin manifest                                                   |
| `.mcp.json`                  | Stdio MCP server: `node ${CLAUDE_PLUGIN_ROOT}/server.mjs`         |
| `server.mjs`                 | Minimal MCP stdio server (`initialize`/`ping`/`tools/*`)          |
| `lib/search.mjs`             | Ported search engine (request, parse, enrich, cite, format)       |
| `lib/auth.mjs`               | Standalone OAuth (PKCE + local callback or pasted URL), refresh   |
| `lib/*.d.mts`                | Type declarations for the OpenCode TS plugin importing these libs |
| `scripts/login.mjs`          | CLI: `login` (default) · `--paste` · `--status` · `--logout`      |
| `commands/login.md`          | `/antigravity-search:login` slash command that runs the script    |
| `tests/`                     | Offline engine tests: `node --test tests/`                        |

OpenCode has its own in-app `/antigravity-login` command (see the counterpart plugin's
README); both run the same script against the same store.

## Setup (once per machine)

```bash
# 1. Register this repo as a local marketplace (loads the plugin in place,
#    so edits to the repo take effect on the next session / /reload)
claude plugin marketplace add ~/dotfiles/claude

# 2. Enable the plugin — or rely on the enabledPlugins entry already in
#    ~/dotfiles/claude/settings.json
claude plugin install antigravity-search@dotfiles

# 3. Sign in (shared with the OpenCode plugin)
~/dotfiles/claude/antigravity-search/scripts/login.mjs
```

`claude plugin validate ~/dotfiles/claude/antigravity-search` should report
validation passed.

`/antigravity-search:login` also works inside Claude Code: it is a prompt that
has Claude run the login script via Bash (with a 5-minute timeout for the OAuth
wait). Running the script in your own terminal skips that round-trip entirely.

## Credentials

- Stored in `~/.local/state/antigravity-search/auth.json`, mode 0600, written
  atomically; `ANTIGRAVITY_SEARCH_AUTH_FILE` overrides the path.
- Contains `{access, refresh, expires, projectId, email}`. Access tokens are
  auto-refreshed 5 minutes before expiry; a rejected refresh token means
  signing in again (`scripts/login.mjs`).
- Machine-local and secret: never tracked by dotty, never read by Claude's file
  tools (path policy denies them), and the MCP server returns search results
  only — tokens never enter model context.
- Login uses Google's public Antigravity desktop OAuth client (the same public
  constants the Antigravity CLI ships); override with
  `ANTIGRAVITY_SEARCH_CLIENT_ID` / `ANTIGRAVITY_SEARCH_CLIENT_SECRET`.

## Knobs

| Env var                            | Effect                                                         |
| ---------------------------------- | -------------------------------------------------------------- |
| `ANTIGRAVITY_SEARCH_AUTH_FILE`     | Credential store path                                          |
| `ANTIGRAVITY_BASE_URL`             | Override the API endpoint (must be *.googleapis.com)           |
| `ANTIGRAVITY_USER_AGENT`           | Override the CLI user agent                                    |
| `ANTIGRAVITY_PROJECT_ID`           | Fallback project id when discovery returns none                |
| `ANTIGRAVITY_NO_SOURCE_ENRICH=1`   | Skip redirect resolution / title fetch                         |
| `ANTIGRAVITY_SEARCH_CALLBACK_HOST` | Loopback bind for the OAuth callback (127.0.0.1/::1/localhost) |
