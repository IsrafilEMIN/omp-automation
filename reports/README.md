# reports

Persistent warnings, alert delivery, and log storage for omp-automation. Warnings and alert events live in SQLite; log records live in `<data_dir>/log.jsonl`.

## API

- `init(s)` creates the report tables. `core.open` calls it.
- `notice(s, id, text, action)` adds or updates a persistent warning. Repeated calls with the same id keep the first `since` time. When `alert` is configured, opening a warning queues one `begin` event.
- `clear(s, id)` removes a warning. When it existed and `alert` is configured, clearing queues one `end` event.
- `syncNotices(s, prefix, items)` reconciles warnings whose ids start with `prefix` against `items` (`{id, text, do}`), adding missing ones, updating changed text or action, and clearing absent ones.
- `async flush(s)` reconciles expired MCP logins into stored warnings when `alert` is configured, then delivers queued alert events in order. Each event is sent to the alert command through the shell as one JSON line on stdin: `{format: 1, program: "omp-automation", id, text, do, since, event: "begin" | "end"}`. An event is removed only after the command exits 0. A failed or timed-out command leaves the event queued for a later flush; a later event waits behind it. `flush` never throws.
- `status(s)` returns format 1: `{format, program, state, facts, messages}`. `state` is `attention` when messages exist, otherwise `ok`. Each message is `{id, text, do, since}`. Expired MCP logins appear as `mcp:<server>` warnings using the local result from `mcp.expired`. `status` reads local files and the database only and never runs alerts or writes state.
- `log(s, level, run, block, text)` prunes records older than `log_days` and appends one record `{format: 1, time, level, run, block, text}` to `log.jsonl`. Levels are `info`, `warning`, and `error`; other values become `info`. Empty or missing run and block become `""`.
- `async logs(s, {last, run, follow, json})` prints stored records, optionally filtered to an exact `run`, limited to the last `last` matching records, and with `follow` keeps printing appended matching records until the process stops. Plain text is the default; `json` prints one format 1 object per line.

## Guarantees

- Callers pass trusted, nonsecret strings. This module never copies auth tokens, alert command output, or arbitrary error details into warnings or logs. MCP warnings contain only the configured server name.
- Timestamps in SQLite are integer milliseconds; public `since` and log `time` values are ISO UTC strings.
- New log files and temporary replacements are written with mode `0600`. Old records are filtered on every read and removed from the file when the oldest record has expired.
- `status` performs no network access, spawns no process, and returns from local records well under one second.
