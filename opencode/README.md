# OpenCode config

Two profiles, the same split as Pi (`pi/settings.json` for the CLI, `pi/bb/settings.json` for bb):

| Profile | Config dir              | Files                                          |
| ------- | ----------------------- | ---------------------------------------------- |
| CLI     | `~/.config/opencode`    | `opencode.json` (shared) + `opencode.jsonc`    |
| bb      | `~/.config/opencode-bb` | `opencode.json` (shared) + `bb/opencode.jsonc` |

bb uses the bb profile once its OpenCode provider setting "OpenCode config directory" is set to the
absolute path `/home/<user>/.config/opencode-bb` (`$HOME` expanded; it becomes `OPENCODE_CONFIG_DIR`).
Neither bb nor OpenCode expands `~`: a literal `~/.config/opencode-bb` makes OpenCode load and create
`./~/` under the working directory, without any of the secret denies. That variable replaces the global config
dir, so the bb profile links its own copies of `AGENTS.md`, `agents/`, `commands/` and `plugins/`
(see `dotty.toml`).

## How the two files merge

OpenCode loads `opencode.json` and then `opencode.jsonc` from the config dir (both, in that order):

- `permissions` concatenate in load order and the last matching rule wins, so profile-specific
  denies in `opencode.jsonc` override the shared catch-all allow.
- `agents` merge by id; `mcp.servers` merge by name (later file wins); `plugins` concatenate.
- `default_agent` takes the last value set.

`opencode debug agents` (with `OPENCODE_CONFIG_DIR` set) prints each agent's effective permission list.

Neither profile sets `default_agent` or defines an orchestrator agent: both start on the built-in
`build` agent. `agents/orchestrator.md` is appended to root sessions by a plugin (CLI:
`opencode-orchestrator-instructions`; bb: its agent-instructions plugin), so OpenCode's own base
prompt and AGENTS.md stay in front of it and the prefix stays cacheable.

## Notes on the shared `opencode.json`

JSON has no comments, so they live here.

- `compaction.buffer: "20%"` compacts at 80% of the model's window (background summarizing is on by
  default).
- OpenCode v2 has no native LSP: a v1 `lsp` block is accepted but ignored. Diagnostics and language
  servers come from the `mcp.servers.pi-lens` entry.
- `permissions` start with the catch-all allow, then the denies, then the carve-out allows (each
  carve-out must come after the deny it overrides):
  - secret material on disk (read + edit): SSH/GPG/keyrings, cloud CLIs, package-registry tokens,
    other AI tools' credential stores, pi/bb/omp credential stores (including the
    antigravity-search OAuth store `~/.local/state/antigravity-search/auth.json`, shared by
    `claude/antigravity-search` and `plugins/opencode-antigravity-search`), this machine's OpenCode
    state (`service.json` of both profiles, opencode-secrets files), system secrets, browser cookies,
    generic secret-shaped files;
  - shell access to credential material: shell resources are raw command text (not home-expanded), so
    patterns anchor on `/.ssh/`-style substrings that match both `~` and absolute forms;
  - carve-outs (read only): `*.env.example`, `*.example`/`*.template`/`*.sample` credential files,
    test fixtures, public keys. There are no shell carve-outs: a shell resource is the whole command
    text and the last match wins, so an allow such as `*id_*.pub` would also allow
    `cat ~/.ssh/id_ed25519 ~/.ssh/id_ed25519.pub`, and `*.env.example*` would allow any command that
    merely contains that string (`cat ~/.aws/credentials # .env.example`). Shell commands naming
    those files stay denied; read them with `read`.
- Trim (Pi parity; profile-specific parts live in each `opencode.jsonc`):
  - `execute` deny (last rule of the shared list): the documented Code Mode switch. It drops the
    `execute` tool and the Code Mode guide from the prompt, and turns Code Mode tools into direct
    tools, so the ones we do not use are removed below.
  - `"-<plugin id>"` entries in `plugins` remove built-in tool plugins at registration, which is more
    reliable than a permission deny (denies left tools in the Code Mode catalog, opencode#64369):
    `opencode.tool.websearch` and `opencode.tool.webfetch` (the web stack is `pi-web-access` plus
    antigravity `google_search`), `opencode.tool.image-generate`, `opencode.tool.video-generate`,
    `opencode.tools.mcp-resources`, `opencode.tool.automation` (`automation_*`) and
    `opencode.tools.mcp-events` (`opencode_list_mcp_events`).
  - Tools of the `opencode.tools` plugin match permissions only by their namespaced name
    (`opencode_session_rename`, not `session_rename`).
  - Guard: `tests/opencode-trim.sh`.
- MCP servers:
  - `pi-web-access`: Pi's web stack (search, fetch).
  - `pi-lens`: code intelligence through pi-lens's MCP server (`npx -y -p pi-lens@4.5.3
    pi-lens-mcp`; pinned, npx-cached after the first run, so no global install). pyrefly (Python,
    the project's `pyrefly.toml` is honored) and the native TypeScript 7 server (tsgo, auto-detected
    from the project's own `typescript@7`) are the language-server primaries. Pi runs the same engine
    as a package and Claude Code uses the same MCP command (user scope in `~/.claude.json`). Kill
    stale pi-lens MCP processes (or use `--standalone`) after config changes, since the background
    service reuses MCP server processes across runs.
- Plugins: OpenCode 2.4.2 loads every directory under `plugins/` in both profiles, whether or not
  `opencode.json` lists it (the list only carries options). A CLI-only plugin is removed from bb with a
  `"-<plugin id>"` entry in `bb/opencode.jsonc`; the id equals the directory name. Every plugin
  directory must be classified in `tests/opencode-trim.sh`. Dependencies come from the post-merge
  hook (`.githooks/opencode-plugins`, also `mise run opencode-plugins`); tests: `bun test` in the
  plugin dir (`opencode-secrets`: `bun run test`, which runs the suite with a temp `HOME`).
  - `opencode-secrets`: secret redaction.
  - `opencode-fff`: FFF file and content search as native tools (`ffgrep`, `fffind`).
  - `opencode-cliproxy`: CLIProxyAPI model autodiscovery (limits from its extended catalog, Pi
    parity). The key comes from `$CLI_PROXY_API_KEY` in the server's environment, never from config.
  - `opencode-antigravity-search`: Google Search grounding via the Antigravity backend; shares the
    engine and credentials with `claude/antigravity-search` (log in once with
    `node ~/dotfiles/claude/antigravity-search/scripts/login.mjs`).
  - `opencode-model-blacklist`: hides the models listed in Pi's `pi/model-blacklist.json` (same rules).
  - `opencode-multi-edit`: replaces `edit` with Pi's `{path, edits[]}` multi-edit; GPT models keep
    OpenCode's own `patch`.
  - `opencode-workflow` (CLI only): the `workflow` tool — `chain`, `tasks`, or a `script` that calls
    `agent()`/`parallel()` in the codemode sandbox — run as child sessions (bb has workflowz).
  - `opencode-orchestrator-instructions` (CLI only): appends `agents/orchestrator.md` to root
    sessions after AGENTS.md, through a session instruction entry; children (subagent, workflow
    steps), title and compaction requests get nothing, and no agent prompt is replaced. bb removes
    it by id because its agent-instructions plugin already appends the same file.
  - `opencode-codemode`: the `code` tool — JavaScript in a QuickJS (wasm) worker that calls other
    tools, with a token-budgeted description of the callable tools, `store`/`load` per session and
    10K-token output (head+tail, full text spilled to a temp file). Nested calls skip other plugins'
    hooks, so `opencode-secrets` publishes a restore/scrub bridge and the plugin fails closed without
    it (see the plugin README).

## After merging this layout

The live `~/.config/opencode` is a directory of per-file links, and before this split it linked only
`opencode.jsonc`. Until the new shared `opencode.json` is linked, a running OpenCode has **no secret denies,
no MCP servers and no plugins**. bb also runs its own `opencode serve` processes (not the background
service), and until step 4 they read the CLI profile, so bb threads would get the CLI-only `workflow` and
worktree tools. Run all steps together, before OpenCode or bb's OpenCode threads are used again:

0. Before merging: `opencode service stop`, and let bb's OpenCode threads go idle (or stop bb), so no
   server starts between the merge and the links.
1. Merge, then confirm the post-merge hook printed `bun install` for the new plugins
   (`opencode-model-blacklist`, `opencode-multi-edit`, `opencode-workflow`); if `bun` was missing it
   skips silently, so run `mise run opencode-plugins`.
2. `dotty link opencode agents`, then `dotty status opencode agents` (no missing or broken links).
3. Start the background service again (`opencode service restart`) so it reloads both files.
4. Point bb's OpenCode provider setting "OpenCode config directory" at an absolute path such as `/home/<user>/.config/opencode-bb` (`$HOME` expanded; bb passes the value through unexpanded and OpenCode does not expand `~`, so `~/.config/opencode-bb` would load a literal `./~/` directory with none of the secret denies). Then restart bb (or its
   OpenCode provider) so it spawns servers with `OPENCODE_CONFIG_DIR` set.
5. Check both profiles: `opencode debug agents --standalone` (CLI) and
   `OPENCODE_CONFIG_DIR=$HOME/.config/opencode-bb opencode debug agents --standalone` (bb) show the
   secret denies (for example `~/.ssh/*`) for every agent and no orchestrator agent. In one new bb
   OpenCode thread, check that the system prompt carries `agents/orchestrator.md` once, after
   AGENTS.md, and that the tool list has no `workflow` and no `opencode_worktree_*`.

## Permission layers

OpenCode appends each agent's frontmatter `permissions` after the config rules, and last match wins. An
`allow` in agent frontmatter (or in a profile `opencode.jsonc`) would therefore re-open a shared secret deny,
so both may only add denies (guard: `tests/opencode-profiles.sh`). The built-in `plan` agent's own
`edit * deny` comes before the config's catch-all allow, so `plan` can edit files; this predates the split.
