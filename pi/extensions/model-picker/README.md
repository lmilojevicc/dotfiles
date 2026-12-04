# Model picker

`/model-picker` opens a compact provider/model browser. The configured prefix followed by `m` opens the same picker through `prefix-keybinds` (unless overridden). It dispatches a public Pi event rather than submitting a slash command, leaving the editor and expanded paste contents untouched even during streaming or compaction. If the picker is absent, the prefix action warns without replacing the draft.

- **Enter on a model (while navigating):** switch this session and save its provider + model ID as the **global startup default**. In Vim search, Enter only returns to navigation.
- **Tab / Shift+Tab:** move between providers and models. Up/down and page keys navigate the focused pane; Enter in providers returns to models.
- **Search:** fuzzy-match provider, ID or name, with punctuation-insensitive exact and substring matches ranked first. Search stays in place when changing scope. The sidebar lists All, Favorites, then available providers, each with live query counts including zero matches.
- **Escape:** leave Vim search first, then clear the retained query, then close without switching or saving. Native `tui.select.*` keybindings (including remaps) are honored with the limited Vim exceptions below. Left/right, home/end and deletion remain search editing keys.
- **Ctrl+F on a visible model:** toggle its favorite. `★` marks favorites; `*` independently marks the current session model. Stars and counts update only after saving. In All/provider scopes, toggling keeps the visible order, highlighted physical row and scroll position unchanged. Native selection keys remapped to Ctrl+F take precedence. Identity includes both provider and ID.
- **Favorites scope:** show only saved favorites in the available/session catalogue, across providers. Toggle results reconcile membership in the existing match order without re-sorting, including fresh external changes. A surviving selected tuple stays selected; otherwise its row index selects the next neighbor (or previous at the end). Removing the last keeps the query and Favorites scope with “No favorites yet”. Search with no matching favorites shows “No matching models”.
- On opening, an actual query edit/clear, or an actual scope change, favorites are ranked in their saved order, then the current nonfavorite, then provider/ID. Merely switching pane focus or navigating models never re-sorts. Opening selects the current model if favorite, otherwise the first available favorite, otherwise current, otherwise first. Search tiers remain primary, with favorites in saved order within each tier and the remaining fuzzy order retained.

## Navigation configuration

Edit **`~/.pi/agent/model-picker.json`** (repository: `pi/model-picker.json`). The loader uses `join(getAgentDir(), "model-picker.json")`, so a custom `PI_CODING_AGENT_DIR` relocates the file to that agent directory:

```json
{ "vimMode": true }
```

Vim navigation is **enabled in the checked-in config for this setup**. Set `false` to restore standard immediate text search. Both `/model-picker` and prefix `m` resolve the effective agent directory and read this file fresh on **every opening**; no reload is needed for config edits. Missing file/field safely falls back to `false`. Malformed JSON, non-object roots, a nonboolean `vimMode`, or unreadable files warn with the path and fall back to `false`; unknown fields are ignored. Config symlinks are read normally. Opening never creates, repairs, migrates or writes config. The old `extensions/model-picker/config.json` and project-local files are ignored, with no fallback to them or to the default home directory when an agent-directory override is set. There are no watchers, project overrides or command toggles.

- **NORMAL** starts in models: `j`/`k` move down/up with the existing list behavior; `h` focuses providers and `l` models (repeating either stays there). `/` enters SEARCH without inserting a slash, retaining query, pane and input cursor. Other ordinary typing is ignored. Enter/native confirm in providers returns to models; on a visibly rendered model it switches and saves.
- **SEARCH:** type normally, including literal `j/k/h/l` and `/`. Enter/native confirm **or** Escape/native cancel returns to NORMAL, retaining query and pane, without selecting, saving, toggling favorites or clearing. From NORMAL, cancel clears a retained query, then closes on the next cancel.
- Arrows, page keys and Tab/Shift+Tab remain navigation fallbacks in both states. In SEARCH they do not leave search; left/right edit the input. Ctrl+F toggles a visible model in either state, unless a native selection binding uses Ctrl+F (the native action wins).
- Limited remap exceptions: explicit NORMAL `j/k/h/l` and `/` beat conflicting printable selection remaps; SEARCH printable text beats selection remaps, left/right remain editing, and Enter/Escape always exit search. Other native selection remaps, including nonprintable keys, remain available. Hints omit NORMAL bindings shadowed by Vim letters.
- Bracketed paste is ignored in NORMAL, never executed as navigation. SEARCH delegates paste to Pi's Input, including its single-line newline/tab handling; embedded command/control characters do not invoke picker actions. Pi's terminal buffer assembles fragmented paste start markers; the picker also protects streamed payloads and split end markers.

This is a small modal list navigator, not a full Vim editor or motion system. Mode/pane changes do not re-sort or move the viewport. Input focus, hardware cursor and IME placement follow host focus only in SEARCH (or standard mode).

## Layout

A centered floating overlay, 80 columns wide at most (narrower terminals get their width minus a one-column inset each side) and at most 85% height / 22 rows. It has a rounded frame, a provider sidebar (All, Favorites, providers with live counts) and a model list, drawn with the active Pi theme:

```
╭──────────────────────────────────────────────────────────────────────────────╮
│ ● Model picker                                                               │
│ / search: >                                                                  │
├────────────────────────┬─────────────────────────────────────────────────────┤
│ › All (7)              │   ★  anthropic/claude-sonnet-5-5         128k think │
│   Favorites (2)        │ › ★* anthropic/claude-opus-5-5           128k think │
│   anthropic (3)        │      anthropic/claude-haiku-5-5          128k think │
│   google (1)           │      google/gemini-3-pro                 2.1M think │
│   openai (2)           │      openai/gpt-6                          1M       │
│   openrouter (1)       │      openai/gpt-6-mini-extremely-long…   128k think │
│                        │      openrouter/deepseek/deepseek-v4     128k think │
├────────────────────────┴─────────────────────────────────────────────────────┤
│ Enter save · Esc close · / search · j/k move · h/l pane · Tab pane           │
│ Ctrl+F favorite                                                              │
╰──────────────────────────────────────────────────────────────────────────────╯
```

- Model rows are columns: `›` selection marker (accent), `★` favorite, `*` current session model, the name (provider/ID in All and Favorites, ID inside a provider) ellipsized with `…`, then dim badges for context window and `think` (reasoning). The selected name is accent + bold; the current model is green; secondary info is dim.
- Badges drop out when keeping them would squeeze names below 32 columns and a visible name would not fit beside them.
- The active sidebar scope stays accented while browsing models; counts are dim.
- Footer hints are dim with the key in bold, packed whole (never truncated): Enter save (or back to models) and Escape clear/close first, then Vim and Tab/Ctrl+F hints as space allows. In Vim SEARCH the footer is `Enter/Esc navigate`.
- `[session]` marks a restricted catalogue. Below 64 columns only the focused pane shows (its scope in the title); decoration is dropped on very small terminals. The unframed component needs 20 columns × 4 rows; smaller shows “Resize required” and accepts only Escape.
- Input is ignored until a frame at the current terminal size has rendered, and confirm/favorite toggles act only on a visibly rendered row. Viewports move only enough to reveal the selection; page keys use the real body height; frame height stays stable when Favorites empties.

## Catalogue and defaults

Opening uses the cached available registry; it does not discover providers, refresh credentials or make model API calls. A nonempty `ctx.scopedModels` strictly limits both panes and search. Cycling scope is never changed. There is no background refresh; reopen after Pi updates its catalogue.

The native `/model` command and `app.model.select` remain unchanged. This extension does not patch Pi internals or manage roles. It requires interactive terminal mode, not RPC/print/JSON.

Each confirmed selection loads a fresh public `SettingsManager` using the current project trust state. **Global** load errors prevent switching; a malformed trusted project settings file is only a warning here, exactly as Pi treats it, so a damaged `.pi/settings.json` cannot block the switch or the global default. A failed model switch never saves the global default. A thrown switch reports that the active model **may have changed**: Pi can assign it before a transcript write fails. Successful switches persist the paired global default using native locking and field merging, preserving unrelated/concurrent valid settings edits. Both load and queued save errors are checked; a switched-but-unsaved result is reported explicitly, without pretending to roll back the session.

Trusted **project settings override global defaults**. CLI options and restored sessions can also override startup selection. This extension does not update Pi's in-memory settings cache: the native selector's saved-default marker can remain stale until **reload or restart**. It never reloads automatically.

### Settings safety boundary

Existing malformed JSON and non-object global roots (arrays, null, scalars) are rejected before loading and checked again immediately before saving. Missing and empty files follow Pi's native semantics. Invalid JSON introduced before the native locked write is rejected by Pi without overwriting it.

Pi (checked on 1.8.0) still does not validate object roots inside its locked write — an array root is silently rewritten as `{"0": …}` — and its file storage is not exported through the public package API. A concurrent edit to a **valid JSON array** in the tiny interval after the final preflight check but before the queued native write can therefore be normalized/overwritten by Pi. Preflight validation cannot eliminate that native race. No private imports or alternate settings storage are used. Native writes also do not promise atomic-rename/crash durability.

## Favorites

Favorites live in `getAgentDir()/model-favorites.json`: an object whose `favorites` array holds JSON tuple strings `["provider","id"]`, which stay unique when a provider or ID contains a slash. Other strings are kept in the file but star nothing. Unavailable favorites remain stored but cannot broaden the cached/session-constrained catalogue. New favorites append; removing and readding moves them to the end. There are no favorite sections or management screens, and native `/model` stays untouched.

Opening reads without writing. Only an explicit Ctrl+F toggle writes; cancel and default-model save do not touch favorites. Each toggle rereads the file, preserves unrelated JSON fields and unavailable IDs, then uses a same-directory temporary file and atomic rename, retaining existing permissions and cleaning temporary files on failure. A missing file (or missing `favorites` field in an object) is empty. Invalid JSON, non-object roots, malformed arrays/members and unreadable files are rejected without repair, migration or deletion. Symlinks/non-regular files are refused; read-only files can be read but cannot be replaced. Correct the file/access externally and retry or reopen. Errors remain visible without preventing browsing or default-model saving; stars update only after successful persistence. At minimum height, a compact favorites-error search prefix preserves the row, cursor and primary controls.

Atomic replacement is **not multi-process locking** or crash durability: simultaneous external writers can still race between the fresh read and rename, losing an intervening update or changing the target's type/permissions. There is no background synchronization; reopen to pick up external changes, or toggle to reread. This is deliberately not a new storage engine.

## Deployment

The extension loads through the directory-wide extensions symlink; `dotty.toml` also links `pi/model-picker.json` to `~/.pi/agent/model-picker.json`. That static target does not follow `PI_CODING_AGENT_DIR`; a custom agent directory needs its own config file (without one, `vimMode` defaults to `false`). Reload Pi after changing the extension code; config edits need only a reopen.

## Tests

```sh
npm --prefix pi/extensions/model-picker test
npm --prefix pi/extensions/prefix-keybinds test
```

Tests use Node's built-in runner, the globally installed Pi runtime/TUI and temporary agent-root config fixtures and favorites/SettingsManager directories (HOME and PI_CODING_AGENT_DIR are isolated before imports/opening); no dependency installs, model requests or real user configuration reads/writes. Runtime tests load both extensions through Pi's real loader, check native selector prototype stability, and drive the installed TUI/host overlay through an in-memory terminal with a ten-line below-editor widget. They exercise call-time agent-directory overrides, scratch default-home paths, read-only config symlinks, ignored stale package/project config, fresh true/false/invalid/absent config on command and prefix reopen, Vim state/key priorities, literal and fragmented paste, focus/hardware cursor/IME behavior, dark/light fixed chevron columns, stable viewports, real collapsed paste storage, direct prefix dispatch during streaming/compaction, cancel/confirm/errors, resize visibility, and the installed AgentSession mutation-before-throw path. No physical PTY or live model service is exercised. Node must support `--experimental-strip-types` and `module.registerHooks` (tested with Node 26 / Pi 1.8.0).
