# opencode-codemode

The `code` tool: the model writes JavaScript that runs in a QuickJS (wasm) worker
and calls OpenCode's other tools, with the secrets handling that OpenCode 2.4.2's
plugin API does not provide for nested calls.

Pi parity: `{ code }` input, `await tools.<name>(args)`, `console.log`, `return`,
`store`/`load`, `searchTools()`, a token-budgeted description of the callable
tools, and 10K-token output with head+tail truncation, the full text spilled to a
temp file. Nested results never reach the model; only the script's output does.

Loaded in both profiles (CLI and bb); `tests/opencode-trim.sh` classifies it as a
BOTH plugin.

```sh
bun install
bun test tests/        # sandbox, bridge, description and `code` tool tests (no OpenCode, no model)
bash e2e/check.sh      # live OpenCode 2.4.2 against a local mock model
```

## Layout

| file                  | role                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------ |
| `index.ts`            | the plugin: registers `code`, wires the bridge, the session store and the output     |
| `code.ts`             | the model-facing surface: description (budgeted signatures), result text, truncation |
| `search.ts`           | the BM25 ranker behind `await searchTools("query")`                                  |
| `sandbox/index.ts`    | host side: `createSandbox({ functions, store, … }).run(code)`, slot pool, abort      |
| `sandbox/worker.ts`   | worker entry: one QuickJS VM per script, host RPC, deadline accounting               |
| `sandbox/prelude.ts`  | guest prelude: `tools`, `console`, `store`/`load`, configured globals                |
| `sandbox/protocol.ts` | worker ↔ host messages                                                               |
| `sandbox/tools.ts`    | nested tool bridge: filtering, restore → decode → execute → scrub → truncate         |
| `sandbox/secrets.ts`  | the `opencode-secrets` bridge key and lookup                                         |

T7 imports the sandbox by relative path (`../opencode-codemode/sandbox/index.ts`);
its dependencies resolve from this plugin's `node_modules`.

## Options

`plugins[].options` (only `opencode.json` needs an entry when a non-default value
is wanted; the directory is auto-loaded):

| option                 | default       | meaning                                                     |
| ---------------------- | ------------- | ----------------------------------------------------------- |
| `enabled`              | `true`        | register nothing when `false`                               |
| `debug`                | `false`       | append `[timing]`, `[hooks]`, `[tools]` lines to the result |
| `timeoutMs`            | `60000`       | script deadline, compute time only                          |
| `hardTimeoutMs`        | `timeoutMs×3` | wall-clock cap, host waits included                         |
| `memoryLimitMb`        | `256`         | QuickJS heap cap per script                                 |
| `maxCalls`             | `100`         | nested calls per script                                     |
| `maxOutputKb`          | `1024`        | `console.*` and return-value bytes inside the sandbox       |
| `maxOutputTokens`      | `10000`       | output cap before truncation + spill                        |
| `inlineBudgetTokens`   | `3000`        | description budget for tool declarations                    |
| `requireSecretsBridge` | `true`        | refuse nested calls when `opencode-secrets` is not loaded   |
| `allowedTools`         | —             | explicit allowlist instead of the agent's permission rules  |

## The `code` tool

`code({ code })` runs the source as an async function body in a fresh VM. The
script sees:

- `await tools.<name>(args)` — every tool the calling agent may call, minus
  `execute`, `code`, `workflow`, `subagent` and anything the agent's rules wholly
  deny; resolves to `{ text, output?, metadata? }`, rejects with an `Error` on
  failure (`Promise.allSettled` keeps the successes);
- `console.log/info/warn/error` — one line per call in a `<console_output>` block;
- `store(key, value)` / `load(key)` — a JSON map kept per session in OpenCode's
  plugin storage (`ctx.storage`, namespace `codemode-store/<sessionID>`), written
  only when the script succeeds; 256 KB per value and 1 MB in total. Only the keys
  a script changed are written, under a per-session lock, so two `code` calls
  OpenCode runs in parallel keep each other's values;
- `await searchTools("query")` — BM25 over the callable tools, returning
  `{ name, signature, description }[]`;
- top-level `await` and `return`. No Node, file system, network or timers.

The description is generated at setup from the tools registered then, each under
the id OpenCode shows the model (`opencode_worktree_create`,
`pi-web-access_web_search`) — the bridge accepts that id and the tool's own name.
One declaration per tool inside a 3,000-token (12,000-char) budget:
`/** first description line */` plus `name(args: { … }): Promise<{ text: string; … }>`.
The static intro above the declarations measures 1,011 characters (~253 tokens),
so about 11,000 characters of the default budget go to signatures. A name that
is not an identifier is quoted, and scripts call it as `tools["name"](args)`.
Tools that do not fit are listed by name with a pointer to `searchTools()`; when
even their names overflow, the list is truncated (`… and 12 more`), so only a
budget smaller than the intro itself can be exceeded.

The first `code` call rebuilds the description once and re-registers the tool,
because setup runs too early for two things: OpenCode has not merged each agent's
config rules into `agent.list()` yet (so a profile-wide deny such as the CLI's
`opencode_models` would still be listed), and plugins that load after this one
(`ffgrep`, MCP servers) have not registered their tools. The rebuilt description
drops every tool no agent may call, lists the tools OpenCode already showed the
model first (so a later plugin's namespace members cannot push `read`/`grep` out
of the budget), then the late arrivals; all later requests in that process are
accurate. The first request after a server starts still carries the setup-time
list, and a listed tool that the calling agent's own rules deny is refused at
call time with the reason.

A successful script returns a normal result; a failed one throws, so OpenCode
marks the call an error, and the message keeps the partial output, the script
error with QuickJS's stack (script line numbers) and the calls made before the
failure. Output over the cap keeps its first and last halves with an omission
marker, and the full text is written to a temp file whose path is in the result
(one directory per process, the newest 20 spills kept).

When the calling agent's permission rules cannot be read (`ctx.agent.list()`
throws, or the agent is missing), the tool refuses the run: a script that could
call a tool the agent may not use is worse than a script that cannot run.

## Sandbox

```ts
const sandbox = createSandbox({
	functions: { read: async (args) => ({ text: "…" }) },
	globals: ["log"], // optional: also available as a top-level `log(...)`
	timeoutMs: 60_000,
	store: { cursor: 1 }, // optional: JSON the script reads with `load()`
});
const result = await sandbox.run(
	"const file = await tools.read({ path: 'a.txt' }); return file.text",
);
// result: { ok, value, logs, calls, store?, error?, timings }
```

The sandbox knows nothing about OpenCode, tools or secrets: the only capability a
script has is the functions the caller passes in, each an async call over
`postMessage`.

| limit                                 | default                 | behaviour when hit                                                                                                    |
| ------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| script deadline (`timeoutMs`)         | 60 s                    | VM interrupt → `kind: "deadline"`; **pauses while the script waits on a host call and resumes when any call settles** |
| hard wall-clock cap (`hardTimeoutMs`) | `timeoutMs × 3`         | VM interrupt, and the host terminates the worker 250 ms later                                                         |
| memory (`memoryLimitBytes`)           | 256 MiB                 | `InternalError: out of memory` inside the script                                                                      |
| output (`maxOutputBytes`)             | 1 MiB                   | `console.*` lines beyond it are dropped (`logsDropped`); an oversized return value fails with a `RangeError`          |
| concurrency                           | 2 sandboxes per process | further runs queue FIFO; `queueTimeoutMs` (60 s) then `kind: "queue"`                                                 |
| abort (`signal`)                      | —                       | `SharedArrayBuffer` flag + `worker.terminate()`; the script settles in milliseconds even mid-loop                     |
| store                                 | —                       | 256 KiB per value, 1 MiB in total; a failed script returns no store                                                   |

`result.calls` records every nested call: `ok`/`error` once it settled,
`discarded` when the script finished without awaiting it (the host still ran it,
but its result never reached the script), `cancelled` when a stop or the deadline
ended the run first. The list is copied when the run settles, so a late settle
cannot rewrite an already returned result.

The VM runs in a worker thread, so a spinning script never blocks the OpenCode
server's event loop and a user stop ends it immediately. The worker entry is a
`.ts` file next to the module; pass `workerUrl` when bundling.

## Nested tool bridge

`createToolBridge({ tools, call, agentPermissions, options })` returns
`{ names, list, blockedReason?, call(name, input) → { text, details?, isError } }`
and does, per call:

1. **visibility** — drops `execute`, `code`, `workflow`, `subagent`, the calling
   tool itself and anything the agent's permission rules wholly deny (last
   matching universal rule wins, as in the config);
2. `restoreInput(tool, input)` — placeholders become real values (read-only-tool
   skip included), so a nested write or shell command acts on real bytes;
3. input decoding against the tool's own Effect schema;
4. raw `execute` with `codemode: true`, the parent call id and the forwarded
   abort signal, like core's own nested runner;
5. `scrubValue` on the result **and** on every error text the bridge builds
   (decode errors are built from the restored input), so the script never sees a
   registered secret and cannot derive a prefix from one;
6. head+tail truncation of the text, and the same 50 KiB cap on the structured
   `output`/`metadata` (an oversized field becomes a note).

What a nested call still does **not** get, because OpenCode 2.4.2 has no public
pipeline entry point (see `research/T8a-spike.md` §3):

- other plugins' `execute.before`/`execute.after` hooks — the secrets bridge
  above replaces exactly those two operations;
- image normalization — `file` items are dropped with a note;
- the session's effective permission ruleset — agent rules are used, and
  per-resource denies keep working through each tool's own `permission.assert`.

**Fail closed**: without the published secrets bridge, every nested call is
refused and `names` is empty (`requireSecretsBridge`, default on). A script that
can read a real secret and derive from it is worse than a script that cannot run.

## Secrets bridge

`opencode-secrets` publishes, per `setup()`:

```ts
globalThis[Symbol.for("opencode-secrets.bridge/v1")] = {
  restoreInput(tool: string, input: unknown): unknown,
  scrubValue(value: unknown): unknown,
};
```

Both are the same closures its hooks call, so nested calls behave like direct
calls for this pair of operations. A derived value (a prefix, a length) is _not_
scrubbed — the scrubber matches registered values — which is exactly why the
bridge scrubs the nested result instead of trusting the outer call. A reload that
disables `opencode-secrets` withdraws the bridge, so nested calls fail closed.

## Tests

Unit tests are model-free (`bun test tests/`, 99 tests at T8): the sandbox, the
bridge, the description budget, truncation, and the `code` tool through a fake
plugin context (registration, nested calls, restore/scrub order, the session
store, failure output, `searchTools`, spill).

`e2e/check.sh` runs a live 2.4.2 against a local mock OpenAI-compatible server
with a private `HOME`, `OPENCODE_CONFIG_DIR` and XDG dirs, denies `provider.use`
for `opencode` and `*`, allows only `mock`, and aborts unless `opencode models`
lists nothing but `mock/*`. It covers: two reads plus a grep in one script, a
denied nested shell, the secrets bridge (whole value and a prefix/length derived
in the script), stack traces, the deadline, the memory cap, hook coverage, a
wholly denied tool being absent from the script's tool set, `store`/`load` across
two calls in one session, truncation with the spill file, a user stop during a
spinning script, and the description's budget (it prints the captured tool count
and the description length).
