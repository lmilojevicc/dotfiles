## Linking

- `dotty.toml` is the link map: one `[packages.<name>]` per directory, each link `source` (relative to the package) → `target`.
- Most targets are symlinks into this repo, so **editing a linked file edits the live config**, and tools that write their own config (Pi, lazygit, …) write straight into the repo. Check `git status` before assuming a diff is yours.
- When you add, move or remove a tracked file, update `dotty.toml` and run `dotty link <package>`; `dotty status <package>` shows broken or missing links.
- Never track secrets or machine state: auth tokens, caches, sessions. Link those per machine instead.
- System services (for example `bb.service`) live in the NixOS config at `~/nixos`, not here.
- Agent instructions have one source each in `agents/`: edit `agents/AGENTS.md` for rules every agent gets, `agents/orchestrator.md` for the main agent only. Plain Pi, OpenCode and bb's agent-instructions plugin all read them from there; never copy them into `pi/` or `opencode/`.

## Layout

| Path                                                 | Notes                                                                                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `zsh/`, `starship/`, `tmux/`, `ghostty/`, `wezterm/` | Shell and terminal                                                                                                                         |
| `nvim/`                                              | Lua config (lazy.nvim); format with StyLua (`nvim/.stylua.toml`); `lazy-lock.json` is tool-managed                                         |
| `mise/config.toml`                                   | Runtimes and global CLI tools                                                                                                              |
| `scripts/`                                           | Small CLIs linked into `~/.local/bin`                                                                                                      |
| `tests/`                                             | Repo self-checks, one `bash tests/<name>.sh` per guard                                                                                     |
| `pi/`                                                | Pi coding agent (see below)                                                                                                                |
| `agents/`                                            | Harness-neutral agent instructions: `AGENTS.md` (all agents) and `orchestrator.md` (main agent only)                                       |
| `opencode/`                                          | OpenCode CLI and bb profiles, subagents and plugins (see below); `agents/orchestrator.md` is appended by a plugin, never an agent `system` |
| `aerospace/`, `rift/`, `omniwm/`, `neru/`            | macOS window management                                                                                                                    |

## Pi

- `pi/settings.json` → `~/.pi/agent/settings.json`: the plain Pi config with every package and local extension.
- `pi/bb/settings.json` → `~/.pi/agent-bb/settings.json`: the config BB runs (`PI_CODING_AGENT_DIR=~/.pi/agent-bb` on `bb.service`). It lists only the packages BB needs, and local extensions by path (`~/.pi/agent/extensions/<name>`); anything not listed does not load in BB.
- Keep both files as ordinary Pi settings: plain package strings, no filter objects, no generated entries. Install a BB package with `PI_CODING_AGENT_DIR=~/.pi/agent-bb pi install <source>`.
- Code intelligence is the `pi-lens` package (Pi's built-in MCP is off: `-builtin:mcp` — no MCP servers in Pi at all). Its global config `pi/pi-lens/config.json` links to `~/.pi-lens/config.json`: pyrefly runs pinned through `uvx --from pyrefly==1.5.0 pyrefly lsp` (no global install, independent of nvim's mason copy) and the built-in pyright server is disabled; TypeScript 7's native server (tsgo) is auto-detected from a project's own `typescript@7`. OpenCode (`opencode/opencode.json`) and Claude Code (user scope in `~/.claude.json`) reach the same engine through pi-lens's MCP server (`npx -y -p pi-lens@4.5.3 pi-lens-mcp`). Install with `PI_CODING_AGENT_DIR=~/.pi/agent-bb pi install npm:pi-lens` after merging.
- `~/.pi/agent-bb/auth.json` and `models.json` are machine-local symlinks to `~/.pi/agent`; never add them to the repo.
- `pi/extensions/` holds local extensions, one directory per extension (see `pi/EXTENSIONS.md`). Most have a `package.json`; run tests from the extension directory with `npm test`. Tests must use a temporary agent dir and must not assert the contents of user-editable files (settings, prompts, config JSON).
- `pi/prompts/` holds prompt templates, one `.md` file per `/command` (`state-machines.md` → `/state-machines`). It is linked into both `~/.pi/agent/prompts` and `~/.pi/agent-bb/prompts`, so new commands load in plain Pi and in BB after `/reload`.
- Pi docs and types ship with the managed install: `~/.pi/agent/install/releases/<version>/node_modules/@earendil-works/pi-coding-agent/{docs,dist}`. Read them instead of guessing the API; Pi cannot unload an extension it loaded from settings.

## OpenCode

- Two profiles, the same split as Pi: CLI `~/.config/opencode` and bb `~/.config/opencode-bb`. Both load the shared base `opencode/opencode.json` (secret denies, MCP servers, plugin options) and then their own `opencode.jsonc`: `opencode/opencode.jsonc` (CLI) or `opencode/bb/opencode.jsonc` (bb). Neither sets `default_agent` or an orchestrator agent: both start on the built-in `build` agent. Permissions concatenate in that order and the last match wins; details in `opencode/README.md`.
- The orchestrator policy (`agents/orchestrator.md`) is appended, never an agent `system`: the CLI's `opencode-orchestrator-instructions` plugin adds it to root sessions only (children, titles and compactions get nothing), and bb's agent-instructions plugin does the same for its threads. An agent whose `system` held the file would replace OpenCode's base prompt.
- bb uses the bb profile only after its OpenCode provider setting "OpenCode config directory" is set to an absolute path such as `/home/<user>/.config/opencode-bb` (`$HOME` expanded; bb passes the value through unexpanded and OpenCode does not expand `~`, so `~/.config/opencode-bb` would load a literal `./~/` directory with none of the secret denies). It becomes `OPENCODE_CONFIG_DIR`. The user sets it in bb's settings (not in this repo); agents do not change it.
- `OPENCODE_CONFIG_DIR` replaces the global config dir, so the bb profile links its own `AGENTS.md`, `agents/`, `plugins/` and `commands/` (`dotty.toml`); new shared files need a link in both profiles.
- OpenCode loads every directory under `opencode/plugins/` in both profiles. Remove a CLI-only plugin from bb with `"-<plugin id>"` in `opencode/bb/opencode.jsonc`, and classify every new plugin directory in `tests/opencode-trim.sh`.
- Put settings both profiles need in `opencode.json` (plain JSON, so explain them in `opencode/README.md`), profile-only settings in the profile's `opencode.jsonc`. Guards: `tests/opencode-profiles.sh` (layout), `tests/opencode-trim.sh` (tool and agent trim), `tests/opencode-instructions.sh` (orchestrator prompt and agent prompts).
- Inspect a profile without touching the live service: `OPENCODE_CONFIG_DIR=<dir> opencode debug agents --standalone` prints each agent's effective permissions.

## Testing

- Pi extensions: `npm --prefix pi/extensions/<name> test`.
- OpenCode plugins: `bun test` in `opencode/plugins/<name>` (or `bun run test`).
- Scripts: `bash tests/<name>.sh` (`screenshot-mode` needs macOS BSD `sed`; `mise-migration` predates the per-host `mise/config.<host>.toml` split and fails on the missing shared config — fix or retire it when convenient).
- Neovim: `nvim --headless -u NONE -l nvim/tests/<name>.lua` (each file's header has the exact command).
- Report failures as they are; do not weaken tests to make them pass.

## Commits

- Conventional Commits with a scope: `feat(pi): …`, `fix(nvim): …`, `chore(mise): …`. One logical change per commit; explain why in the body when it is not obvious.
- Commit or push only when asked. Do not delete files or retire extensions without asking first, even when they look unused.
