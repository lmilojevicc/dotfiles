# permission-yolo

Silences every permission prompt the `@gotgenes/pi-permission-system` would
raise — persistently, from its own config file — while the deny list in that
same config stays enforced.

## Why

The permission system is fail-closed by design: a bash command it cannot
parse, or one hiding behind a wrapper (`bash -c`, `eval`, `sudo`, `xargs`,
`find -exec`), floors `allow` up to a synthetic `ask` — and no permission rule
can defeat those floors. The only upstream escapes are the per-session
`pi --auto-approve` flag or `/permission-system:auto-approve on`; a durable
file-level switch does not exist (the old `yoloMode` key was removed in v45).

This extension uses the system's own authorizer seam instead of patching its
source or pinning a stale fork: it registers a chain link that answers every
`ask` with `allow`, on every node (root session, subagents, headless `-p`
runs). The link decides nothing until it is named in the config.

## Setup

Requires `npm:@gotgenes/pi-permission-system` (43.0.0+ for `authorizerChain`).
Loaded automatically in plain Pi through the `~/.pi/agent/extensions` symlink;
BB lists it by path in `pi/bb/settings.json`.

```jsonc
// ~/.pi/agent/extensions/pi-permission-system/config.json
{
	"authorizerChain": ["yolo"],
	"permission": {/* … deny rules keep deciding … */},
}
```

## What stays enforced

- **The JSON deny list.** A `deny` is settled in the gate before any chain
  link runs; nothing here can convert it.
- **The `path` and `external_directory` surfaces.** The chain owner's
  delegation envelope downgrades this link's `allow` to a `defer` on those
  surface families, so tightening them in the config raises prompts the link
  cannot silence. With the repo's allow-all `path`/`external_directory`
  policy those surfaces never ask, so in practice the link answers the four
  fail-closed synthetic asks: `<unparseable-bash-command>`,
  `<unparsed-bash-subtree>`, `<opaque-bash-wrapper>`,
  `<indirection-bash-wrapper>`.
- **Gate errors.** An internal gate failure blocks the call rather than
  asking; no chain link is consulted, so this extension changes nothing there.

Every auto-allowed ask lands in the permission review log as an
`authorizer_allowed` decision (`permissions:decision` event:
`resolution: "authorizer_allowed"`, `origin` naming the rule that asked), so
what slipped through the fail-closed edges stays auditable.

## How it resolves the permission system

A local extension cannot `import("@gotgenes/pi-permission-system")` — the
package is installed under `<agentDir>/npm/node_modules`, never in this
repo's tree — so the extension reads the process-global `Symbol.for()` slot
the system publishes its per-session services under (ADR 0012), the same slot
its public `getPermissionsService` accessor reads. On `permissions:ready`
(the provider publishes before emitting) it looks up that node's service and
registers; `session_shutdown` disposes, and a repeated emission re-registers
into a fresh `/reload` generation.

## Test

`npm test` (from this directory).
