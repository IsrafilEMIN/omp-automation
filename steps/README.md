# Steps

A step is one unit of work in a run. `validateStep(step)` checks it and throws
`78` on an invalid step. `execute(s, step, ctx, cwd, timeoutMs, source)` runs
it and returns `{ output }`, `{ key, until }` for a wait, or `{ skipped: true }`.
`source` is `config` or `agent` for jobs, and is omitted by standalone use.

`ctx` is `{ run, steps, inputs, memory, last_output }`. `run` holds `id`,
`workflow_id`, `workflow_version` and `trigger`. Step ids match
`^[a-z0-9][a-z0-9_-]{0,63}$`. Common fields are `when`, `timeout_ms` and
`retry_on_crash` (`safe` or `never`). `when` holds one condition or a list.
Conditions have `path`, optional `op`, and optional `value`; operators are
`truthy`, `falsy`, `eq`, `ne`, `contains`, `startsWith`, `matches`, `lengthEq`,
`lengthLte`, `lengthGte`, `gt`, `gte`, `lt`, `lte`. References use
`{{path}}` and read the context. A whole-value reference keeps its type;
inside text, objects become JSON and missing values become empty.

Each kind lives in its own file under `steps/kinds/` and owns its fields,
validation and execution. Run `bun steps/generate.js` from the repository root
to regenerate `steps/registry.js` before a build. This keeps the registry
static for compiled Bun 1.4 binaries.

## Kinds

- `template`: `value` is rendered and returned.
- `set`: stores `value` in `ctx.memory` under `key`, or under the step id when
  `key` is absent. Returns the value.
- `shell`: runs `command` with `/bin/bash -c` in `cwd` (or a rendered `step.cwd`).
  `env` is an object of rendered values; `stdin` is rendered (objects become
  JSON). Inputs are available as `AUTOMATION_INPUTS` when present. Commands
  that contain `{{` are refused: pass data through `env` or `stdin`. Dangerous
  environment names (loader, shell startup, path and input overrides) are
  refused. JSON output is parsed; other output is trimmed text. Failures use
  `1`; timeouts use `124`.
- `mcp`: calls `server` and `tool` with rendered `args` and the effective
  timeout. Returns the unwrapped JSON value.
- `digest`: takes `from` (a step output reference), optionally selects
  `fields`, and returns `{ digest, fields, value }` using a SHA-256 of
  canonical sorted JSON.
- `extract`: takes `from` and returns the value at `path`, or the first
  regular-expression match found in strings up to depth 8.
- `assert`: checks `condition`; fails with `message` or a default message, and
  returns `{ ok: true }`.
- `approval`: waits for a person. The current protocol takes `summary` and a
  SHA-256 `digest`, using the configured `approval_server` and `approval_tool`.
  The legacy protocol keeps all old fields: `server`, `create_tool`,
  `get_tool`, `request` and a SHA-256 `binding`. Mixing the two protocols is
  refused. Legacy fields are allowed only in config-owned jobs. `expires_ms`
  defaults to 86400000 and `poll_ms` must be at least 1000.
  The wait's approved output is `{ status: "approved", decision: "approved",
  digest, response }`; legacy output is `{ status: "approved", ask_id, digest,
  ask }`.
- `prompt`: renders `prompt`. Fresh mode runs `config.prompt_command` (default
  `omp`) in `cwd`, or a rendered `step.cwd`. For an `omp` command the baseline
  arguments are supplied: `-p --no-title --session-dir <data_dir>/sessions
  --session-id <id> --max-time <seconds>`, followed by `model`, `tools`,
  `approval_mode` (`--model`, `--tools`, `--approval-mode`) and the prompt.
  `{{prompt}}` and `{{session_id}}` in `prompt_command` are substituted; other
  commands receive the prompt as their final argument unless it was placed.
  A step's own `command` cannot contain templates; agent-owned job commands
  require approval when the job is stored. Worker prompts set
  `OMP_AUTOMATION_WORKER=1`. Returns `{ status: "ok", code: 0, session_id,
  output }`. Live mode sends `prompt` to chat `session_id` (or `default`) as a
  wait and does not accept `command`. `expires_ms` defaults to 300000 in live
  mode.
- `live_message`: takes `chat`, `text` and optional `expires_ms` (default
  300000), and registers a chat wait. Its result is the JSON delivered to
  `message done`.

## Standalone

`bun cli.js step run` accepts a step file or JSON, earlier step outputs and a
timeout. Jobs with no inputs have no `inputs` key in their context. Type and
field validation happens before execution; wait-producing kinds register the
wait synchronously in SQLite.
