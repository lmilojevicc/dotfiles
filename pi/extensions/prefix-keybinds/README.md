# Prefix Keybinds

A Pi extension that turns one prefix key into a configurable command layer.

## Commands

- `/prefix-keybinds` or `/prefix-keybinds show`: open the help palette with every mapping.
- `/prefix-keybinds actions`: list the Pi and extension actions a key can map to.

There is no command or wizard that writes configuration: edit the JSON file by hand (dotfiles link `pi/prefix-keybinds.json` to `~/.pi/agent/prefix-keybinds.json`).

## Configuration

Configuration is merged in this precedence order (later files override earlier values and bindings):

1. Global: `~/.pi/agent/prefix-keybinds.json`
2. Project: `<cwd>/.pi/prefix-keybinds.json`
3. Environment override: `PI_PREFIX_KEYBINDS_CONFIG` (an absolute path, or a path relative to `<cwd>`)

Supported fields are `prefixKey`, `timeoutMs`, `showHelp`, `cancelKeys`, `replaceDefaults`, and `bindings`. A binding is an action id (`"m": "pi.model-picker"`), an object `{ "action", "label", "description" }` to change what the hints show, or `false` to remove a key inherited from the defaults or a lower-precedence file. `?` is reserved for the help palette.

Keys and actions are validated when a file is read: a key Pi's matcher cannot report (a typo such as `ctrl_+x`, or a bare word such as `foo`) or an unknown action id is reported as a warning (unknown actions with the closest valid ids) and ignored, instead of disarming the layer.

The config files are re-read when one of them changes (a stat signature is checked per key press), so edits apply without restarting Pi.

The default bindings are `m` (model picker), `r` (reload), `n` / `l` / `g` / `f` (session new, resume, tree, fork), `e` (external editor), `o` (tool output), `t` (thinking blocks) and `c` (copy). Because the layer owns `ctrl+x`, Pi's native `app.message.copy` shortcut is unreachable while it is installed; `c` maps the same action one key deeper, and `app.thinking.save` (`ctrl+s` natively) can be mapped the same way. Pi has no `/peek` command, so the layer offers no peek action: an unbound key after the prefix is reported instead of being submitted to the model.

The default `m` mapping is `pi.model-picker`: browse providers/models, switch this session and save the global startup default. It uses the public `model-picker:open` Pi event with a synchronous acknowledgement callback, never editor submission, so drafts and expanded pastes survive streaming/compaction. An absent picker produces a warning without inserting a command or changing the draft. Install the sibling [model-picker](../model-picker/README.md) extension. Native `/model` and `app.model.select` are unchanged; explicitly map `m` (or another key) to `app.model.select` to use the native selector instead. Global/project/environment overrides remain authoritative, including unsetting `m`. `/reload` is the only remaining slash action and keeps its existing submission behavior.

Press the configured prefix to activate the layer, then press a mapped key. The layer cancels on a configured cancel key (default: Escape or Ctrl-C) or after `timeoutMs` (default: 2000 ms). Unknown second keys are consumed and reported. Press prefix then `?` for the help palette.

While the layer is armed, a hint panel appears below the editor: a title rule with the prefix key and the help/cancel keys, then the bindings in aligned columns (keys in the theme accent, descriptions muted). It renders at the current terminal width: it uses as many columns as keep each description at least 20 cells wide, reads top to bottom, and clips long descriptions with `…` instead of wrapping. `showHelp: false` keeps only the title line. The footer status shows a short `<prefix> … · ? help` marker.

The editor wrapper is installed on a deferred timer after `session_start`, so editor/theme extensions can install first. It wraps the active editor factory, forwards ordinary input, and composes disposal with the original editor. `session_shutdown` disarms a layer left active, because Pi replaces the patched editor without disposing it.

## Tests

The focused tests use Node's built-in test runner and local module stubs; they install no dependencies and make no network requests.

```sh
npm test
```
