# opencode-model-blacklist

Hides blacklisted model IDs from OpenCode: the OpenCode counterpart of the Pi
[`model-blacklist`](../../../pi/extensions/model-blacklist/README.md) extension, reading the
same list.

## Configuration

- Source: **`~/dotfiles/pi/model-blacklist.json`** (repository: `pi/model-blacklist.json`), the
  one list both harnesses read. Override with `options.file`, which must be absolute or start
  with `~`. The plugin context exposes no config directory, so a relative path would resolve
  against the server's cwd; it is rejected with a warning and nothing is hidden.
- Format and glob semantics are Pi's, documented in the Pi extension's README: `providers` maps
  a provider ID to patterns, `global` applies to every provider, case-insensitive full-string
  globs with `*`, `?`, `{a,b}`, `<5.5`/`>=5.5` version comparisons, `3.8+` thresholds, and
  `!`-prefixed negation gates; keys starting with `_` are inert. The matcher is imported from
  `pi/extensions/model-blacklist/{rules,patterns}.ts`, not copied, so the two cannot drift.
  Only the config reader is reimplemented (Pi's `config.ts` imports the Pi runtime).
- A missing, unreadable or malformed file logs one warning and hides nothing; invalid entries
  log and are skipped. The plugin never throws into the server.
- The file is read once when the plugin starts; restart the server after editing it.

## Loading

The plugin is **not** inert: OpenCode 2.4.2 auto-loads every directory under
`<config dir>/plugins/`, so it runs with default options in every profile whose `plugins/`
contains it, with or without a `plugins` entry. A profile's `plugins` list configures it or
turns it off:

```jsonc
"plugins": [
  // options for the auto-loaded copy (an explicit entry replaces the discovered one):
  { "package": "./plugins/opencode-model-blacklist", "options": { "file": "~/elsewhere/model-blacklist.json" } },
  // turn it off, either way:
  { "package": "./plugins/opencode-model-blacklist", "options": { "enabled": false } },
  "-opencode-model-blacklist", // removes it by plugin id
]
```

Both ways of turning it off were checked with `opencode models --standalone` on 2.4.2 (temp
config dir, mock provider): with `"-opencode-model-blacklist"` the module still loads but
never applies its rules, and with `enabled: false` the explicit entry replaces the discovered
copy, so no default-options copy keeps filtering.

## Mechanism and limits

A `ctx.model.transform` callback sets `enabled = false` on every blocked model. OpenCode replays
model transforms whenever the catalogue is rebuilt, so models a provider plugin (e.g.
`opencode-cliproxy`) adds or refreshes later are filtered too.

Disabled rather than removed: OpenCode's config-provider transform applies
`providers.<id>.models` entries with `editor.update`, which re-creates a removed model, so
`editor.remove` does not stick for models declared in config. Disabled models are dropped from
`opencode models`, the model picker and the default-model fallback.

Like the Pi extension this hides, it does not hard-block. In the v2.3.2 source an exact-ID lookup
(`models.get`, used for `--model` or an agent's `model`) does not check `enabled`, so a
blacklisted model named explicitly probably still resolves (not verified live on 2.4.2).

## Tests

```sh
bun install   # once
bun test tests/
```
