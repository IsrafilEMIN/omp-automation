# omp automation extension

This extension connects omp sessions to the standalone `omp-automation` CLI. It never reads the database, job folders, or secrets; scheduled jobs, phone approvals, and alerts keep running without it.

## Setup

1. Put the `omp-automation` executable on `PATH`.
2. Set `OMP_AUTOMATION_CHAT_CONFIG` in the omp extension environment to the absolute path of your `config.yml`. This setting belongs only to the extension; the `omp-automation` CLI never falls back to it and always receives `--config <path> --json`.
3. Configure omp to load the `omp/` directory (entry `omp/index.js`). Restart or reload the session after changing either setting.

If `OMP_AUTOMATION_CHAT_CONFIG` is unset, the extension never invokes the CLI: tool calls return an error telling you to set it, and session start shows `omp-automation status did not answer`.

## Tools

Registers 11 tools backed directly by CLI subcommands:

`automation_list`, `automation_get`, `automation_create`, `automation_update`, `automation_pause`, `automation_resume`, `automation_delete`, `automation_run`, `automation_history`, `automation_templates`, `automation_install_template`.

- `automation_create` and `automation_update` parse the job JSON object and pass it inline, never as a file path.
- Each tool returns `{ content: [{ type: "text", text }], details }`; CLI or validation failures return `error: <message>` instead of throwing.

## Status warnings

At `session_start`, the extension runs `omp-automation --config <path> --json status` with a 2-second timeout:

- Exit `0` with valid JSON: shows nothing.
- Exit `1` with valid JSON `messages[]`: shows each message with `ctx.ui.notify(..., "warning")`.
- Timeout, spawn failure, other exit code, or bad JSON: shows `omp-automation status did not answer`.

Status checks catch all errors and never block omp from starting beyond the 2-second timeout.

## Live chat messages and lifecycle

- Sessions started by an AI prompt step set `OMP_AUTOMATION_WORKER=1`. The extension returns immediately and registers no tools, hooks, status checks, or pollers.
- Interactive (`ctx.mode === "tui"`) sessions poll sequentially every 1000 ms for both `default` (any open chat; the CLI lease decides the winner) and the session's own ID from `ctx.sessionManager.getSessionId()` (or a generated UUID if absent). Overlapping polls are prevented by a busy guard.
- For each claimed message, the extension calls `await api.sendUserMessage(message.text)`. Only after that call resolves does it call `message done <id> <lease> {"status":"delivered"}`.
- If `sendUserMessage` throws, or `message done` fails, the extension leaves the lease to expire so the CLI can redeliver it.
- On `session_shutdown`, polling stops and the timer is cleared without marking undelivered messages as done.
