# opencode-multi-edit

Pi's multi-edit as OpenCode's (v2) built-in `edit` tool. It's the OpenCode counterpart of Pi's
`edit` (`@earendil-works/pi-coding-agent` 1.6.1, `dist/core/tools/edit.js` + `edit-diff.js`).

```jsonc
// input
{ "path": "src/a.ts", "edits": [{ "oldText": "…", "newText": "…" }, …] }
```

- Every `oldText` is matched against the **original** file (not incrementally), must match exactly
  once, and must not overlap another edit. All edits are applied in one write, or none are.
- Matching runs on the LF view `read` shows. Each edit tries an exact match first; only an edit with
  no exact match falls back to one fuzzy pass that ignores trailing whitespace, NFKC differences and
  typographic quote, dash and space variants (OpenCode's two fallback tiers combined). Only the
  lines such a fuzzy edit touches are rewritten from the normalized text; exact edits and every
  other line keep their bytes. An exact edit on a line a fuzzy edit rewrites is rejected ("touch the
  same lines") instead of being lost. Pi differs here: once any edit is fuzzy, it matches every edit
  against the normalized text.
- CRLF files stay CRLF (new lines take the ending of the line they replace) and a UTF-8 BOM is kept.
- Models that send the stock shape (`oldString`/`newString`, `filePath`), a single edit object, or
  `edits` as a JSON string are normalized in an `execute.before` hook before validation. OpenCode's
  own `opencode.tool.input.repair` hook runs first and deletes undeclared keys from objects whose
  schema says `additionalProperties: false`, so the input schema leaves that out (checked live by
  `e2e/run.sh`).

## How it replaces the built-in

`ctx.tool.transform(editor => editor.update("edit", …))` swaps description, input schema and
`execute` and keeps the built-in's name and options (permission `edit`, `codemode: false`).
Because the name stays `edit`, OpenCode's name-based model rules still apply: GPT models
(`gpt-*` except `gpt-4*`/`*oss*`) get `patch` and never see this tool.

Transforms replay in registration order on every rebuild, and the built-in registers before
user plugins, so the update applies after it. A config reload only invalidates the registry
(`ctx.tool.reload()`), it does not re-register the built-in, so the order holds. If `edit` is
missing when the transform runs, the plugin logs
`[opencode-multi-edit] built-in "edit" tool is not registered` instead of silently no-oping, and
its two hooks (input conversion, prompt line) stay off, so they never touch some other `edit`.

OpenCode's base prompt (agents without their own `system`, e.g. `build`) has a line describing
the stock `oldString`/`newString` schema. A `context`/`compaction`/`generate` hook rewrites that
line to describe `edits[]`, only when `edit` is offered.

## Permissions

Same order as the built-in:

1. A path outside the workspace and project worktree asks `external_directory` for its directory
   (`<dir>/*`, saved as `<project root>/*`), before the file is read.
2. `edit` on the file (workspace-relative resource, `save: ["*"]`), with
   `metadata: { files: [diff] }`, so prompts and the TUI show the diff.
3. A failing edit (not found, duplicate, overlap) still asks `edit`, without a diff, before it
   reports why, so a denied file reveals nothing about its contents.

After approval the file is read again; if it changed while the prompt was open, the edit fails
and nothing is written.

The result carries `metadata.files` (OpenCode's `FileDiff.Info`), which the session UI renders.

## Gaps against the built-in (plugin API limits)

- **No formatter.** The built-in runs OpenCode's configured formatter after writing
  (`FileWrite.commit`); the plugin API has no access to it. Not used in this config today.
- **Plugin-local lock only.** Edits through this tool are serialized per file, but OpenCode's
  `FileMutation` lock (shared with `write`/`patch`) is not reachable, so a concurrent built-in
  write to the same file is not excluded.
- **No miss hint.** The built-in shows the closest lines on a miss when `read` is allowed; the
  plugin API cannot test a permission without prompting, so misses return Pi's plain message.

## Install

```sh
cd opencode/plugins/opencode-multi-edit && bun install
```

`node_modules/` is not tracked (one dependency: `diff`). Without it the plugin logs
`cannot load the "diff" package` once and leaves the built-in `edit` untouched.

OpenCode 2.4.x loads every directory under `<config>/plugins/` by itself, so the plugin is live in
every profile whose config dir links `plugins/` as soon as it is merged. A `plugins` entry only
carries options:

```jsonc
"plugins": [{ "package": "./plugins/opencode-multi-edit", "options": { "enabled": true } }]
```

Opt a profile out with `"-opencode-multi-edit"` in `plugins` or `options.enabled: false`.

## Tests

```sh
bun test tests/     # unit + wiring, fake plugin context
bash e2e/run.sh     # installed OpenCode against a local mock model, see e2e/README.md
```
