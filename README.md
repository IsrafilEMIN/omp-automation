omp-automation runs scheduled jobs that can wait for a person's approval.

## Try it

Use Bun 1.4.2 from a clean checkout. No package install, chat, login or external server is needed for this example.

```sh
bun cli.js --config example-config.yml check examples/hello.yml &&
bun cli.js --config example-config.yml run hello &&
bun cli.js --config example-config.yml history hello
```

Look for `hello from the scheduler` in the first step. State stays in `.example-data`. For scheduled runs, keep `bun cli.js --config example-config.yml serve` in the foreground under a service manager. Stop it with SIGTERM. Never run two schedulers against the same jobs. `run` starts a separate manual run, not a second scheduler.

`bun run check` runs the cases in `spec/` plus the example. `bun run package` builds a standalone executable and a platform archive with a SHA-256 sidecar in `dist/`. Check the digest against a trusted pin before use. Extract the archive into a new directory, put its `omp-automation` on PATH and use it instead of `bun cli.js`. Keep `omp/` only if you want the [chat integration](omp/README.md). For rollback, stop the service in a quiet window and return to your previous binary and matching data snapshot. Do not replace an existing scheduler's database with this one.

## Settings

Pass `--config FILE` on every operation. YAML and JSON are accepted. Relative paths start at the settings file, `~/` at the current user's home. Unknown fields fail with 78. The [settings contract](spec/settings.json) lists types and defaults.

| Setting | Purpose |
|---|---|
| `data_dir` | Private records, run snapshots and logs. Default `~/.local/share/omp-automation`. |
| `source_dirs` | Read-only job folders. Keep these outside writable state. Default none. |
| `agent_jobs_dir` | Writable definitions. Default `agent-jobs` inside `data_dir`. |
| `max_parallel`, `allow_overlap` | Active slots (4), default overlap policy (false). Waiting releases a slot, not the job lock. |
| `approval_server`, `approval_tool` | Set both for phone decisions, including approval to create shell jobs. No CLI can answer one. |
| `mcp_config`, `mcp_auth_file` | Server definitions and a separate private login file (default `mcp-auth.json` in `data_dir`). |
| `prompt_command` | Optional AI command. Only prompt steps need a model runner. |
| `alert`, `log_days` | Optional event command and log retention (30 days). No default notification target. |

Run as a dedicated, unprivileged user. Protect settings, source folders, executables and their parent directories outside the program. Jobs and configured commands run with this user's permissions. This is not a sandbox: someone with arbitrary shell access as that user can change private state. Keep credentials out of definitions, step outputs and messages. Back up private state separately from code.

## Commands

`omp-automation help` prints syntax. `help exits` prints the [exit codes](spec/exit-codes.json). Add `--json` for scripts. Failures return `{code,error}` on stdout in JSON mode; commands that return a state can also exit nonzero with that state. Fields may be added within a format version. A document argument accepts a file, inline JSON or `-` for stdin.

| Owner | Command and result |
|---|---|
| [Jobs](jobs/README.md) | `check FILE`, `list`, `get ID`, `create FILE`, `change ID FILE`, `delete ID`, `pause ID`, `resume ID`, `templates`, `install NAME`. Config wins name conflicts. Only agent definitions can be edited. |
| [Triggers](trigger/README.md) | `trigger next FILE --last ISO --now ISO` gives a planned timestamp or null. |
| [Steps](steps/README.md) | `step run FILE --context JSON --timeout MS` gives output, a skip or a wait key. Pass dynamic shell data through env or stdin, never command text. |
| [Engine](engine/README.md) | `serve`, `run ID --inputs JSON`, `history [ID] --limit N`. See run IDs, states and per-step results. |
| [Waits](waits/README.md) | `wait status KEY`, `message send CHAT TEXT`, `message next CHAT`, `message done ID LEASE RESULT_JSON`. Acknowledge only after delivery. |
| [MCP](mcp/README.md) | `mcp-call SERVER TOOL --timeout MS` takes JSON on stdin. `mcp-login SERVER` saves credentials separately from chat. |
| [Reports](reports/README.md) | `status --json` reads local facts and messages. `log --last N --run ID --follow --json` streams one record per line. |

Another chat client needs only these commands. At startup read `status --json` with a two-second deadline. Show `messages` on exit 1, nothing on 0, and one warning on failure. Poll `message next`, deliver the text, then call `message done` with the lease. No database access is required.
