# opencode-orchestrator-instructions

Appends `agents/orchestrator.md` to the system prompt of root sessions, after `AGENTS.md`, and
gives every other request nothing. Pi parity: Pi appends the same file with `APPEND_SYSTEM.md`
and empties the append slot for subagents; bb's agent-instructions plugin contributes it to main
threads only.

OpenCode 2.4.2 mechanism: one durable **session instruction entry**
(`session.instructions.entry.put`, key `orchestrator-instructions`). The server renders it into
the session's instructions part, after the AGENTS.md sources and the date/env block, so the base
prompt and every agent prompt stay untouched. One entry per session is written once, before the
session's first model request, and never rewritten: every turn of a session sends the same bytes,
which keeps the cached prompt prefix intact (rewriting the system prompt is what broke
deepseek-v4.1-flash caching, opencode#58175).

CLI-only: `tests/opencode-trim.sh` classifies it as `CLI_ONLY` and `opencode/bb/opencode.jsonc`
removes it with `"-opencode-orchestrator-instructions"` (bb's agent-instructions plugin already
appends the file there, and bb threads start on `build`).

```sh
bun install
bun test tests/        # eligibility, file problems, one-put-per-session, compaction strip (no OpenCode, no model)
bash e2e/check.sh      # live OpenCode 2.4.2 against a local mock model
```

## Options

`plugins[].options` (only needed for a non-default value; the directory is auto-loaded):

| option | default                             | meaning                                                                      |
| ------ | ----------------------------------- | ---------------------------------------------------------------------------- |
| `file` | `~/dotfiles/agents/orchestrator.md` | absolute or `~`-prefixed path; a relative path warns and contributes nothing |

## When it contributes

| Request                                                                               | Text                                      |
| ------------------------------------------------------------------------------------- | ----------------------------------------- |
| Root session, `build`/`plan`/any visible `mode: primary` agent                        | yes                                       |
| Root session, session without an explicit agent (the profile's default agent)         | yes                                       |
| Any session with a `parentID` (built-in `subagent`, `workflow` steps, other children) | no                                        |
| Session on a subagent, `mode: all` or hidden agent                                    | no                                        |
| Title request                                                                         | no (title requests carry no instructions) |
| Compaction request                                                                    | no (see below)                            |

The file is read at setup and again for each session's first prompt, so a new session sees the
file as it is on disk; a session keeps the text it was seeded with until it ends. A missing,
blank or unreadable file (or a relative `file`) logs one warning and contributes nothing; it
never fails a session.

The entry belongs to the session, not to an agent, so switching between user-facing primary
agents (Tab in the TUI: `build` ↔ `plan`, which calls `session.switchAgent`) never adds a second
copy. The first prompt of a session decides: a session that starts on a subagent, `mode: all` or
hidden agent stays without the text even if it is switched to a primary one later.

Compaction requests share the session's instruction sources, so the plugin's `compaction` hook
drops this one source and re-joins the rest exactly as the server does (`"\n\n"`). Only the
compaction request is rewritten; a primary request is never touched.

## Verification

`e2e/check.sh` records the requests a local mock model receives and checks: the root `build`
request contains OpenCode's base prompt, AGENTS.md and the text once, after AGENTS.md; the second
turn's system text is byte-identical; a `subagent` child, a `workflow` child, the title request
and the compaction request carry none of it; and with the bb profile as `OPENCODE_CONFIG_DIR` the
plugin does not load.

It also switches the primary agent inside one session (`session.switchAgent`, what Tab does in the
TUI: `build` → `plan` → `build`, and a session created on `plan` → `build`) and checks that every
turn keeps the base prompt, AGENTS.md and exactly one orchestrator block, with the block's bytes
and its distance from AGENTS.md unchanged. The switches themselves are proved by OpenCode's plan
reminder: a switch mid-session arrives as a `<system-update>` **user** message, so the system text
legitimately stays identical; a session created on `plan` gets the reminder spliced into its
system text instead. `--agent` on a continued session changes nothing, so it cannot be used to
test a switch.
