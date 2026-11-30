# End-to-end check (live OpenCode, mock model only)

```sh
bash e2e/check.sh
```

The script never lets OpenCode reach a real or hosted model:

- the config defines only the `mock` provider (`mock.ts`, OpenAI-compatible, on `127.0.0.1`),
- `"policies": [{ "action": "provider.use", "resource": "opencode", "effect": "deny" }]` locks out
  OpenCode's hosted free provider,
- it runs `opencode models --standalone` first and aborts unless every model is `mock/*`.

State is isolated: a fresh `mktemp` dir holds `OPENCODE_CONFIG_DIR` and private
`XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME`; every OpenCode call uses `--standalone` or a
private `opencode serve` on its own port, so the background service and `~/.config/opencode` are
untouched.

`mock.ts` is scripted: a user message `CALL {json}` makes the parent call `workflow` with that
input, a child task `STEP:<key>` answers `output-of-<key>` (`SLOW` in the task delays the answer
30 s, `LOOP:round<n>` answers `done-<n>`), and every request body is saved to `reqs/N.json` with a
timestamp.

What it checks:

1. a 2-step chain (`{previous}` carries the first output into the second child),
2. a 2-task fan-out,
3. `timeoutMs` (4000): a SLOW child is interrupted and reported `timed_out`,
4. `session.list({ parentID })` lists the children of the chain, the fan-out and the script,
5. scripts (`maxSteps` 3 in this run): a second step that consumes the first step's output, a loop
   that stops on a child's answer after 3 rounds, a 3-agent `parallel` fan-out, and a script that
   runs past `maxSteps` and reports the error instead of starting a fourth child,
6. user stop: on a private server it starts a SLOW fan-out — first as `tasks`, then as a script —
   calls `session.interrupt` on the parent after 2 s, and fails unless the mock receives **no**
   model request after the stop. The parent transcript then shows the stopped result and the two
   `cancelled` notices, with no further assistant turn.
