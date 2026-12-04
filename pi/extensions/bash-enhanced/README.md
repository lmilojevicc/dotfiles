# bash-enhanced

Pi's own `bash` tool that never holds the agent for long, modelled on OpenCode's shell tool. A command started with `run_in_background`, or still running after its wait (the timeout, 60 seconds by default), keeps running as a background task. The model gets its output so far, keeps working or ends its turn, and is notified with the result when the task exits. Nothing is killed for running long, so dev servers, watchers, slow builds and commands that hang or loop all leave the agent free.

There is deliberately nothing to poll or wait with. OpenCode, Claude Code and oh-my-pi converged on the same rule: the exit message comes on its own, so the model never sleeps, polls or guesses timeouts. One tool with five parameters is easy for frontier and small models alike.

The `bash` tool is Pi's own (`createBashToolDefinition`) with only its process runner swapped, so its output, truncation, rendering and `shellPath`/`shellCommandPrefix` settings stay Pi's. Everything the model reads about ended tasks flows through one channel ([`events.ts`](events.ts)): exit messages, batched.

## For the model

One tool, `bash`, as usual, plus:

- **`timeout`** (seconds) has OpenCode's meaning: how long the call waits before the command moves to the background (default 60, at most 600); it is not killed. A command started with `run_in_background` is killed that long after it started, and the result says so. Leave it unset for servers.
- **`run_in_background: true`** starts a server, watcher or long build in the background at once. The call still waits one second, so a command that fails straight away (port in use, typo) reports the failure inline. `background`, `is_background`, `runInBackground` and string values are accepted too.
- **`description`**: what the command does in 5–10 words; the user sees it in `/tasks`, the panel and the exit message.
- **`cwd`** (or `workdir`, `working_directory`) runs the command in that directory, absolute, relative to the session's directory or under `~`. A missing directory or a file is refused before anything runs.

A backgrounded result ends with OpenCode's instruction (notified automatically, don't poll, keep working or end your turn), the log path, and how to stop the task: `kill -- -<pid>`, which signals its whole process group. A plain `kill` of a task's pid or group (`kill 123`, `kill -TERM -- -123`) marks that task as stopped on purpose, so it sends no failure message; `kill -0` and `kill -l` only look. The machine-readable half of a backgrounded result reports `task_id`, `running`, a null `exit_code` while it runs, and the `pid` and `log_path`; once ended it also carries `signal`, `killed` and `timed_out`.

Guards that keep models from wasting turns:

- **Exit-1 notes.** Exit 1 from `grep`, `rg`, `diff`, `test`, `[`, `git diff` or `git grep` — the last command of the pipeline, so `… | grep x` counts as `grep` — is explained as a normal result (no matches, differing inputs, a false condition), not an error.
- **No foreground sleeping.** A command that starts with `sleep N` (N ≥ 5 s: `sleep 30`, `sleep 10 && curl …`, `sleep 1m; tail log`) is not run; the answer repeats the no-polling rule and names the running tasks. A sleep inside a loop is left alone: the loop moves to the background like any long command.
- **A bounded number of tasks runs at once** (100, `PI_BASH_MAX_TASKS`): beyond that a command is refused, so a runaway fan-out cannot fill the session with watchers.

**One-shot runs wait longer.** In print and JSON mode (`pi -p`, subagents) the run ends with the model's reply and stops the tasks still running, so a later exit message would reach no one. There the default wait is the 600-second maximum: a build or test run finishes inline, and only a longer command (or one started with `run_in_background`) becomes a task, whose result says that the run stops it.

**A message from the user does not wait for a command.** If the user sends one while a call is waiting (after the first second, so instant failures still report inline), the command moves to the background at once and the result says so. Messages already queued when the call started do not count: a follow-up is only delivered once the agent stops, so ending the wait for it would only make the model call again.

When a task ends, the extension sends a `background-task` message with its exit status, last 30 lines and log path. Tasks that end within half a second of each other share one message (`2 background tasks ended (1 failed).`, then each report). It steers a running turn, or starts a turn when the agent is idle. A task the model killed or the user stopped sends no message. After a print or JSON run has finished, nothing is sent.

A command that exits but leaves processes running in its process group (`npm run dev &`) becomes a task as well, so it can be stopped and its processes are stopped with the session. A process that escaped the group (`setsid`) and keeps the output pipes open no longer blocks the call; it is let go after one second.

Commands run with stdin closed and with editors (`GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `EDITOR`, `VISUAL`) set to `true`; pagers (`PAGER`, `GIT_PAGER`, `MANPAGER`, `SYSTEMD_PAGER`, `GH_PAGER`, `BAT_PAGER`, `DELTA_PAGER`) set to `cat`, `AWS_PAGER` empty and `LESS=FRX`; prompts turned off (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `SSH_ASKPASS=false`, `GH_PROMPT_DISABLED=1`, `DEBIAN_FRONTEND=noninteractive`, `PIP_NO_INPUT=1`, `TF_INPUT=0`, `CLOUDSDK_CORE_DISABLE_PROMPTS=1`, `COMPOSER_NO_INTERACTION=1`); npm's fund, audit and update notices and pip's version check off; and `PYTHONUNBUFFERED=1`. Without a terminal, `git commit` or `git rebase -i` would otherwise sit in an editor forever, a prompt would wait for input that never comes, and Python's buffered output would leave task logs empty. `CI`, `TERM`, `NO_COLOR` and the locale are left alone, since they change how tests and snapshots behave.

## For the user

You manage background tasks the way OpenCode's UI does, without involving the model:

- In the TUI, tasks appear in the Shell tab of the [background-panel](../background-panel) extension's ↓ panel, which counts them in the `background-jobs` status (`↓ 2 shells`; zentui-status-bridge can move it into the zentui editor border as `$jobs`), shows their output and kills them. bash-enhanced publishes them there over the `background-jobs:v1` events ([`background-jobs.ts`](background-jobs.ts)): the row is the command — with its exit code as the badge (`✗ … exit 2 · 14s`, or `signal SIGTERM` when a signal killed it) once it fails — and the output view is headed by the description. Without that extension loaded, `/tasks` is the way in.
- **`/tasks`** opens a picker of every task; pick one to show its output (in a read-only editor dialog) or stop it. `/tasks stop <id>` stops one directly, `/tasks <id>` shows its output.
- A task the user stops does not wake the agent; the model learns about it on its next turn.
- Over RPC (BB), dialogs work through BB's interaction prompts, so `/tasks` works there too. BB drops notifications and widgets, so plain answers (no tasks, a task already ended) appear as `background-task` messages in the transcript instead, which do not start a turn.

## Lifecycle

- Task output goes to `$TMPDIR/pi-bash-tasks/<session id>-<pi pid>/task-<N>.log`, capped at 64 MB (`PI_BASH_TASKS_DIR` moves the root).
- The same directory holds `state.json` (the session's tasks, its Pi pid and `BB_THREAD_ID`) for other programs such as BB's pi-tasks plugin. Creating `stop-<id>` there stops that task as the user, like `/tasks stop <id>`.
- Quitting, `/new`, `/resume` and `/fork` stop every task (SIGTERM, then SIGKILL) and delete the logs. If Pi itself is killed, its exit handler sends SIGKILL to the task groups; only `kill -9` of Pi leaves them running, and the next Pi to start removes the directories of Pi processes that are gone.
- `/reload` keeps tasks running: the new runtime picks them up and reports any that ended in between.

## Configuration

`PI_BASH_WAIT_SECONDS` changes the 60-second default wait, and `PI_BASH_MAX_TASKS` the 100-task cap. The extension replaces `bash` only on macOS and Linux and registers nothing on Windows.

Because `bash` now comes from this extension rather than Pi itself, renderers that only style Pi's built-in `bash` (pi-zentui's semantic Bash coloring) fall back to Pi's plain bash rendering.

## Tests

`npm test` runs real processes and a real Pi session with the faux model, so it needs no provider or network. It covers the foreground wait, moving to the background, ending a wait early for a user message, the timeout as wait and as background deadline, the longer wait of one-shot runs, a task the model kills, `cwd`, batched messages, leftover and escaped processes, abort, SIGTERM escalation, the sleep guard, exit-1 notes, structured result fields, the wake-up message and when it is skipped, the tool text, the background-jobs provider, `/tasks` in the TUI and over RPC, `state.json` and stop requests, and reload versus quit.
