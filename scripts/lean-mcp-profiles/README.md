# Serena code intelligence (lean MCP)

Serena MCP replaces pi-lens and all native harness LSP layers (pi's pi-lens
extension, Claude Code's `*-lsp` plugins, OpenCode's removed LSP feature) with
one lean, harness-independent tool surface.

Measured on a planted-error TypeScript+Python benchmark (pi + DeepSeek v4.1
high): ~24.5k avg context/turn, 319k cache-read, 9/9 accuracy — beats
pi-lens-optimized (32.9k/turn, 526k) and ties Claude Code runs with ~36% less
cache traffic than pi-lens there.

## Stack

| Piece                      | What it does                                                                                                                                                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `../lean-mcp`              | stdio MCP proxy: compacts descriptions, drops tools/params, shapes results. Needed because Serena v2.1 still _registers_ all 29 tool schemas even when a mode deactivates 20 — the proxy is what makes the surface actually lean. |
| `serena-lean.json`         | Proxy profile: spawns serena through `uvx` (pinned `serena-agent` + the adapter, editable; nothing to install but `uv`), applies the lean mode, drops the 20 inactive tools from the client-visible surface.                      |
| `serena-code-intel.yml`    | Serena mode: keeps the 9 symbol/navigation/diagnostics tools; drops memory machinery, onboarding, the instructions manual, and file/shell/editing tools the harness already has.                                                  |
| `../serena-lint-adapter/`  | Python package registering LSP-speaking linters (ruff, oxlint) as external Serena language servers via solidlsp's entry-point mechanism.                                                                                          |
| `../serena-lint-bootstrap` | Dev only: creates a venv (serena-agent + editable adapter) linked as the adapter's `.venv`, for pyright/pyrefly when editing the adapter. Serena does not use it.                                                                 |

## Profile paths

`lean-mcp` expands a leading `~`, `$HOME` and `${HOME}` in an upstream's
`command`, `args` entries, `cwd` and `envFile`, so a profile names the home
directory instead of `/home/<user>` and works on every machine. Only those
exact forms expand: `$HOMEX` and `~user` reach the upstream unchanged. Every
other relative path stays relative to the profile file.

## Language servers per project (`.serena/project.yml`)

```yaml
language_servers:
  - python_pyrefly # strict type checking (see project pyrefly.toml)
  - typescript_tsgo # TypeScript 7 native server
  - python_ruff # via adapter; findings need upstream aggregation (see below)
  - typescript_oxlint # via adapter; same caveat
```

Plus a strict `pyrefly.toml` in the project (template in `project-templates/`).
Measured: pyrefly-strict + tsgo as primaries matches pi-lens's pipeline
accuracy; ruff/oxlint as _secondaries_ spawn but their findings do not yet
aggregate into `get_diagnostics_for_file` (solidlsp queries one primary per
language — upstream limitation, adapter is the groundwork for a fix).

## Harness wiring

- **pi** (`pi/mcp-adapter.json` / `~/.pi/agent*/mcp-adapter.json`):
  `{ "command": "lean-mcp", "args": ["~/dotfiles/scripts/lean-mcp-profiles/serena-lean.json"] }`
- **Claude Code** (`claude mcp add -s user serena --`): same shape. Disable the
  `*-lsp` plugins and `cc-lens` in `enabledPlugins`; schema trimming matters
  less there (tools are deferred behind ToolSearch) — result volume and turn
  count dominate.
- **OpenCode v2** (`opencode.json` → `mcp.servers`): same shape. Note: OpenCode
  v2 has **no** native LSP at all (v1 `lsp` config is accepted and ignored, per
  the V1→V2 migration doc), so this is the only diagnostics layer available
  short of shell-run compilers. OpenCode also reuses MCP server processes
  across runs via its background service — kill stale `serena start-mcp-server`
  processes (or use `--standalone`) after config changes.

## Guard

`tests/serena-mcp.sh` verifies the manifest, the venv, a stub-upstream negotiation
guard (a modern-probing client and a legacy client must both land on
`2024-11-05`), and a live tools/list through the proxy (9 lean tools).

## Protocol revision

The proxy pins MCP `2024-11-05` on both sides. It answers the 2026-07-28-only
`server/discover` probe with `MethodNotFound`, so a client that probes for a
newer era (OpenCode 2.4 defaults to `protocol: "auto"`) falls back to the
`initialize` handshake instead of negotiating a revision whose results
(`resultType`, cache hints, `_meta` envelopes, subscriptions) the proxy does not
build. It also initializes each upstream at that revision: forwarding the
client's version let Serena negotiate 2026-07-28 and answer in shapes the proxy
cannot translate.

## Known trade-offs

- Serena MCP is pull-only: no automatic post-edit diagnostics push (pi-lens's
  push-on-edit is gone with the extension). Compensate with project lint
  configs and instructing the agent to check diagnostics after edits.
- Serena v2.1 executes mode-deactivated tools when addressed directly; the
  proxy hides them from the model, but they are not enforcement.
- pyrefly-strict surfaces import-root artifacts in combined TS/Python
  workspaces; the model filters them (verified across runs).
