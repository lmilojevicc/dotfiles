# End-to-end check (mock provider, installed OpenCode)

```sh
bash opencode/plugins/opencode-multi-edit/e2e/run.sh   # OPENCODE=/path/to/opencode to override
```

`run.sh` starts `mock.py`, a scripted OpenAI-compatible server on a free local port that saves every
request body to `req/req_NNN.json`. It runs OpenCode `--standalone` in a temp dir with its own
`OPENCODE_CONFIG_DIR` and XDG dirs, and with `env -i`, so no live state, credentials or API keys
are used. The plugin is loaded by absolute path.

The run never reaches a real or hosted model:

- `policies` deny `provider.use` for `*` and `opencode` and allow only `mock`;
- `opencode models` must list nothing but `mock/*`, or the script stops before any prompt.

It checks:

1. `mock/claude-mock`, prompt `EDITME`: the mock calls `edit` with two Pi-style edits on a CRLF
   `target.txt`; the file must come out `ALPHA\r\nbeta\r\nGAMMA\r\n`. The recorded requests must
   offer `edit` with the `{path, edits}` schema and no `patch`, and the system prompt must carry the
   multi-edit guidance line, not the stock `oldString` one (`check.py`).
2. `mock/claude-mock`, prompt `LEGACYEDIT`: the mock sends the stock `{path, oldString, newString}`
   input; it must survive OpenCode's input repair and apply (`beta` → `BETA`).
3. `mock/gpt-5-mock`: the request must offer `patch` and no `edit`.

It prints `PASS (<temp dir>)` and keeps the temp dir for inspection.
