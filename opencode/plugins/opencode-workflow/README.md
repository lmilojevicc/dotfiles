# opencode-workflow

OpenCode (v2) plugin: one `workflow` tool that runs several subagents as child sessions, the
declarative slice of pi-subagents workflows. CLI profile only (bb has workflowz): `plugins/` is
auto-loaded in both profiles, so `opencode/bb/opencode.jsonc` removes it with `"-opencode-workflow"`.

```jsonc
{ "chain": [ { "key": "scan", "agent": "researcher", "task": "…", "label": "Scan" },
             { "key": "fix",  "agent": "worker",     "task": "Fix what {previous} found" } ] }
{ "tasks": [ { "key": "a", "agent": "reviewer", "task": "…" }, { "key": "b", "agent": "oracle", "task": "…" } ] }
{ "script": "const s = await agent({ agent: 'researcher', task: 'find X' });\nreturn s.text" }
```

- `chain` runs in order. `{previous}` becomes the previous step's final text; a task without it gets
  every earlier output appended as `<step key=… agent=…>` blocks. A step that does not complete stops
  the chain (later steps are `skipped`).
- `tasks` run in parallel, at most `concurrency` (default 4) at once. Up to `maxSteps` (default 16)
  steps per call.
- Each step is a real child session (`parentID` = caller, title `"<label|key> · <agent>"`, model =
  agent model or the parent's), so it shows in the Subagents tab / mini TUI with drill-down and
  interrupt, and in `session.list({ parentID })`.
- Step status: `completed`, `failed` (including a broken `session.wait` unless the child's outcome
  says it succeeded), `cancelled`, `timed_out` (`timeoutMs` reached: the child is interrupted),
  `skipped`. After an interrupt the call waits up to `interruptGraceMs` for the child to settle.
- Recursion guard: the tool is removed from every child session's tool list and refused there
  (OpenCode's `subagent_depth` only guards its built-in tool).

## Scripts

`script` is the imperative form for workflows the declarative shapes cannot express (a loop until a
condition, a step whose task depends on an earlier answer). It runs in `opencode-codemode`'s
QuickJS sandbox with three host functions and nothing else:

```js
const scan = await agent({ agent: "researcher", task: "list the failing tests", label: "Scan" });
log("scanned: " + scan.sessionID);
if (!scan.ok) return "scan failed: " + scan.text;
const fan = await parallel([
	{ agent: "worker", task: "fix " + scan.text },
	{ agent: "reviewer", task: "review " + scan.text },
]);
return fan.map((step) => step.ok);
```

- `await agent({ agent, task, label? })` → `{ text, sessionID, ok }`. Same child session, title and
  model as a declarative step (`step-<n>` is the key); a failed or cancelled step resolves with
  `ok: false` and its notes in `text` instead of rejecting.
- `await parallel([{ agent, task }, …])` → the results in order, at most `concurrency` (4) children
  running at once. `Promise.all([agent(…), agent(…)])` works too and obeys the same cap.
- `log(text)`: one line in the result's `<script_output>` block (`console.log` lines appear there
  too, before the `log()` ones). Its output shares the sandbox's 1 MiB cap: lines past it are
  dropped and the result reports how many, and past 10 000 `log()` calls the call rejects, so an
  awaited log loop ends instead of pausing the deadline forever.
- `return`: the value becomes the result's `Output:` block; every step's final text is included as a
  `<step>` block, like a chain, so the children's output is not lost when their notices are stubbed.
- No tool calls, no I/O, no timers — that is `code`'s job. Children always start with fresh context.

Limits: `maxSteps` (16) counts every `agent()` call across the whole script and throws inside the
script when exceeded; the script's own deadline (`scriptTimeoutMs`, 60 s) counts compute time only
and pauses while it waits on a child, while `timeoutMs` (when set) bounds the whole run including
those waits. A user stop interrupts every running child and ends the script; the result says the
user stopped it and carries the `<workflow-index>` trailer, so the notices are stubbed as usual.

Permissions: a script names its agents while it runs, so the `workflow` action cannot be asserted up
front with a resource list; each `agent()` call asserts `workflow` for its agent, then `subagent`,
before starting it (an `ask` rule therefore prompts mid-script, and the sandbox deadline is paused
meanwhile). A denied agent makes that call reject inside the script; the script decides whether to
continue.

A failing script does not throw: the result says so (`The script did not finish`) and carries the
QuickJS error and stack, because an error result loses the content part the context hook reads the
dedupe trailer from.

Scripts need `opencode/plugins/opencode-codemode` next to this plugin: the sandbox is imported by
relative path, so removing that plugin stops `workflow` from loading at all, and every script shares
its 2-sandboxes-per-process pool (a busy pool queues, and fails after 60 s).

## Permissions

The call asserts `workflow` (resources: the step agents), then `subagent` once per step agent,
so the rules written for the built-in `subagent` tool apply to workflow children too. A chain or a
task list asserts everything on the parent before any child starts; a script cannot list its agents
up front, so it asserts the same two actions — `workflow` first, then `subagent` — per `agent()` call,
right before that child starts.

The tool description lists visible non-primary agents whose `subagent` and `workflow` rules for the
calling agent are not `deny`. The plugin API cannot evaluate a rule without prompting, so this
filter copies OpenCode's matcher (last matching rule wins, `*`/`?` wildcards, default ask) over the
agent's ruleset, exactly like the built-in tool's own list. The asserts are what actually enforce.

## Double reporting: blocking with dedupe

The call blocks and returns every step's output, ending with a trailer
`<workflow-index stopped="…">childID=state …</workflow-index>`. The server also posts its own
`<background-result kind="subagent">` notice into the parent for each child that goes idle. The
`context`/`compaction`/`generate` hook reads the trailers from the transcript and replaces the first
notice per child **with the same state** with a one-line stub. A notice with a different state (the
child went on after the tool gave up on it, e.g. a wait error) passes through, so its real output is
not lost. The decision is derived from the transcript every time, so the plugin keeps no records
and dedupe survives restarts. Receipt-style was rejected because chains need each output before
the next step starts.

## Stopping

Stopping the call interrupts every running child and the result says the user stopped the
workflow. Interrupted children still post a `cancelled` notice, and that notice wakes the parent
again. When a request's only new content is the cancelled notices of the workflow the user just
stopped, the hook interrupts that request (the model is never called) and stubs the notices with
"The user stopped this workflow … end your turn now" in case the request still goes out. A stop is
recognised from the result trailer, or from a `session.execution.interrupted` (reason `user`) event
for the parent after the workflow started, which covers a stop that lands after the children were
already interrupted. Interrupting a single child from the TUI does not stop the parent.

## Options

`plugins[].options`: `enabled` (default true), `maxSteps` (16), `concurrency` (4), `timeoutMs`
(per step, and the wall-clock cap of a whole script when set; default none), `scriptTimeoutMs`
(60 s, a script's compute-time deadline), `interruptGraceMs` (5000).

## Tests

`bun install && bun test tests/` (mock context, plus real sandbox runs for `script`) and
`bunx -p typescript@5 tsc -p .` (typed against `@opencode/plugin` 2.4.2). `bash e2e/check.sh` runs
the live check against a local mock model (see `e2e/README.md`); it covers a chain, a fan-out, a
timeout, a script whose second step uses the first one's output, a loop, a `parallel` fan-out, a
`maxSteps` overflow, and a user stop mid-script.
