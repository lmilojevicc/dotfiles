# Claude Code config

Managed by dotty (`[packages.claude]` in `dotty.toml`):

| Source          | Target                    |
| --------------- | ------------------------- |
| `settings.json` | `~/.claude/settings.json` |
| `themes/`       | `~/.claude/themes/`       |

Claude Code detects that `settings.json` is a symlink and watches the target, so its
own saves (theme, permission choices) land in this repo. Keep it free of secrets — auth
lives in `~/.claude/.credentials.json`, which is not managed here.

## settings.json

Validated against `https://json.schemastore.org/claude-code-settings.json` (the `$schema`
line). Keys that matter:

| Key                            | Value                      | Why                                                                                                                                                                 |
| ------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env.DISABLE_TELEMETRY`        | `"1"`                      | opts out of telemetry; also disables GrowthBook feature-flag fetching                                                                                               |
| `env.DISABLE_ERROR_REPORTING`  | `"1"`                      | opts out of error/sentry reporting                                                                                                                                  |
| `env.CLAUDE_CODE_DISABLE_CRON` | `"1"`                      | no scheduled/cron tasks (env-var only, no settings key)                                                                                                             |
| `disableArtifact`              | `true`                     | drops the Artifact tool (private web pages on claude.ai)                                                                                                            |
| `disableBundledSkills`         | `true`                     | removes bundled skills + bundled workflows; built-in slash commands stay typable but are hidden from the model. Plugin and `~/.claude/skills` skills are unaffected |
| `feedbackSurveyRate`           | `0`                        | kills the "how is Claude doing?" survey                                                                                                                             |
| `attribution`                  | `{"commit": "", "pr": ""}` | empty string hides commit/PR attribution. `includeCoAuthoredBy` is deprecated in favour of this                                                                     |

Not enabled, available if wanted: `disableWorkflows` (drops the Workflow tool, the single
biggest prompt saving), `disableClaudeAiConnectors`, `autoUpdatesChannel: "stable"`,
`cleanupPeriodDays`, and the `CLAUDE_CODE_MAX_OUTPUT_TOKENS` / `MAX_THINKING_TOKENS` /
`MAX_MCP_OUTPUT_TOKENS` caps.

### Permissions

`permissions.deny` is a mechanical translation of the path policy in
`pi/extensions/pi-permission-system/config.json` (114 `deny` globs), emitted as both
`Read(...)` and `Edit(...)` rules — in Claude Code those two rule families cover _all_
file-reading and file-editing tools (`Write(...)`/`MultiEdit(...)` rules are accepted but
never matched). No `Bash(...)` rules: the source policy is path-based only.

Glob translation: `~/...` stays home-relative, a leading `/` becomes `//` (absolute inside
a rule; a single `/` would anchor at the working directory), and a bare glob such as
`*id_rsa*` becomes `//**/*id_rsa*` (absolute path anywhere).

Where the pi policy re-allows a pattern, the deny is narrowed so the exception survives —
a Claude Code `deny` always wins, so the blanket globs cannot be kept:

| pi                                             | pi allows                          | here                                                                                                                            |
| ---------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `*.env.*`                                      | `*.env.example`                    | enumerated suffixes (`.local`, `.production`, `.test`, `.staging`, `.ci`, `.preview`, `.secrets`, `.vault`, `.prod`, `.dev`, …) |
| `*credentials.json*`, `*service-account.json*` | `.example`, `.template`, `.sample` | the exact basename plus enumerated suffixes (`.bak`, `.old`, `.json`, …)                                                        |
| `*id_rsa*` (`dsa`, `ed25519`, `ecdsa`)         | `*id_*.pub`                        | the exact basename plus backup suffixes, so `id_rsa.pub` stays readable                                                         |

Residual differences from pi: `.env.<suffix>` outside the enumerated list is not denied,
and pi's `*/testdata/*` / `*/fixtures/*` re-allowances cannot be expressed, so those
fixtures stay denied. Add suffixes to the lists in this file if you need more coverage.

The seven tool-name entries (`PushNotification`, `RemoteTrigger`, `SendUserFile`,
`EndConversation`, `SendFeedback`, `DesignSync`, plus `Artifact`/`ShareOnboardingGuide`)
predate this change and are kept as-is. Note the published schema's rule pattern does not
list those newer tool names, so an editor will flag them even though Claude honours them.

Deny rules are a guardrail, not a security boundary — they cover Claude's file tools, not
Bash. Current count: 380 rules (190 paths × Read/Edit, plus the 8 tool names).

## Plugins and code intelligence

`enabledPlugins` in `settings.json` is the list. Plugin scope is user scope, so the entry
lives in the tracked file Claude Code itself edits.

**Code intelligence is pi-lens**: the same engine Pi runs as a package, reached through
pi-lens's own MCP server. Registered user-scope (machine state in `~/.claude.json`) with
`claude mcp add -s user pi-lens -- npx -y -p pi-lens@4.5.3 pi-lens-mcp`; npx caches the
pinned package after the first run. Language-server primaries: pyrefly (Python — the
project's `pyrefly.toml` is honored, unlike the old Serena's bundled pyrefly 1.2.0 which
failed to parse it) and the native TypeScript 7 server (tsgo), auto-detected from the
project's own `typescript@7`.

The former native LSP plugins (`gopls-lsp`, `rust-analyzer-lsp`, `typescript-lsp`,
`pyright-lsp`) were uninstalled and are absent from `enabledPlugins`; cc-lens is
explicitly disabled. On a planted-error benchmark (DeepSeek V4.1 Flash, n=3), pi-lens
beat the previous Serena MCP layer on accuracy consistency, peak context, output
tokens, and wall time. One engine now serves every harness.
`cc-lens@skills-dir: false` stays explicit because skills-directory plugins load by
default when linked.
`.githooks/claude-plugins` still installs whatever `enabledPlugins` enables (the LSP
binary installs were removed with the plugins).

`claude plugin uninstall` removes the `enabledPlugins` entry, so it also rewrites this
file — a local uninstall shows up as a diff here.

`settings.json` is exempt from oxfmt (`.oxfmtrc.json` `ignorePatterns`). Claude Code
rewrites the file itself whenever it saves a setting and expands every inline array, so
formatting it here would leave a permanent one-line diff after the next Claude save.
