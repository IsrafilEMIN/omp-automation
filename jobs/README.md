# Jobs

Jobs defines scheduled definitions, validates them strictly, resolves inputs, keeps runnable schedules, and installs templates. A job lives either in a read-only config folder (`source_dirs`) or the writable `agent_jobs_dir`. Both use direct `.yml`, `.yaml`, or `.json` files. `.yml` and `.yaml` are parsed as YAML; JSON is valid YAML.

## Schema

```yaml
schema: 1
id: demo
version: 1
name: Demo job
description: optional text
project: optional name
cwd: optional working folder
timeout_ms: 60000
paused: false
allow_overlap: false
trigger: {type: every, every: 1h}
ends_at: 2027-01-01T00:00:00Z
inputs:
  limit: {type: number, description: How many, min: 1, max: 10, default: 3}
steps:
  - {id: greet, type: set, value: hello}
```

Required fields are `id`, `name`, `trigger`, and a non-empty `steps` list. `schema` defaults to 1 and may only be 1. `id` matches `^[a-z0-9][a-z0-9_-]{0,63}$`; `version` is a positive integer (default 1); step ids are unique. Unknown fields are refused with code `78`. Step kinds own their fields and validation through `steps.validateStep`; errors name the step id so CLI errors can report a line.

Trigger types are `at`, `every`, and `cron`; see `../trigger/README.md`. `ends_at` is an ISO timestamp with an offset and is inclusive. A relative `at` such as `in 20 minutes` resolves on first sync, and that first deadline is kept. Past `at` is refused by `check`, create, and change; a new config file with a past `at` is isolated as invalid while existing persisted schedules are kept.

Inputs only support `type: number` with `description`, `min`, `max`, and optional `default`. `inputs(job, given)` rejects unknown names and non-number or out-of-range values with code `78`, then returns given values plus defaults.

Shell steps and prompt steps with a custom `command` need approval before an agent creates or changes a job. Legacy approval step overrides (`server`, `create_tool`, `get_tool`, `request`, `binding`) are allowed only in config jobs, never in agent jobs or installed jobs. Commands cannot contain `{{...}}` templates; pass dynamic data in env or stdin.

## Sources and schedules

`sync(s)` scans config folders in order and then `agent_jobs_dir`. It returns sorted entries `{job, source: 'config' | 'agent', dir, paused, next_at, done, allow_overlap}` for runnable jobs. `dir` is the source folder for snapshotting; `next_at` is integer milliseconds or `null`; `allow_overlap` applies the job field over the settings default.

- Invalid files and duplicate job ids inside one source type are isolated, do not run, and appear as persistent `job:` notices. Relative filenames only are shown; raw error text and folder paths stay out of notices.
- A missing or unreadable config or agent folder appears as a persistent `job:folder:` notice. Existing state, waits, schedules, and config ownership for jobs from that folder are preserved while it is unavailable, and resume when the folder is readable again.
- If a config job and an agent job share an id, the config job wins. The agent job is ignored, its state and runs are stopped, open waits and pending creation approvals are closed, old agent failure/missed notices for that id are cleared, and one persistent shadow notice is kept while the conflict exists.
- Agent and config jobs keep paused state in the database; pausing clears `next_at`, resuming computes the next time. Pause and resume work on config jobs without changing their files. One-time jobs marked `done` never run again on resume or reload.
- Changing a trigger recomputes the schedule; changing only other fields keeps the persisted `next_at` and `done`. `advance(s, entry, now)` returns `false` unless the entry is due and still matches the persisted schedule. It atomically compare-and-swaps on the persisted plan, computes the next time from the planned time, and returns `true` when claimed. Missed intervals are skipped, not caught up.

## Mutations and approval

`mutate(s, action, id, rawJob)` supports `create`, `change`, `delete`, `pause`, and `resume`. Create may omit `id` (the job's id is used). Config-owned jobs cannot be created, changed, or deleted through mutations (code `2`); pause and resume are allowed. Unknown ids fail with `78`.

An agent job whose steps include `shell` or a prompt with a custom `command` does not write or replace its file immediately. The mutation creates a wait with job id `create:<id>` using the configured `approval_server` and `approval_tool`, returns `{id, action, status: 'waiting', key, until}`, and writes nothing. Without approval settings the call fails with `78`. Approval state is read locally via `waits.status`; on approval `sync` writes the file (`create`) or replaces it (`change`, version increased) and activates the job. Denial or expiry leaves the old job unchanged. No CLI can approve.

Agent files placed or edited directly in `agent_jobs_dir` go through the same approval. One pending row per job id and digest prevents repeated approval requests; a changed file cancels the old wait and asks once for the new digest, and a denied or expired digest stays blocked until the file changes or is removed. Pending jobs are not returned by `sync` or `list` until approved. Deleting a pending or active agent job removes its file, state, pending row, and waits, and cancels runs. Changing or creating non-command jobs writes directly.

## Templates and public views

`templates(s)` scans `<source_dir>/templates/` in source order and returns metadata `{name, id, title, description, defaults, required_config, trigger}`; a broken template returns `{name, error}` and duplicate names keep the first. `install(s, name, values, start)` merges defaults and values, requires every `required_config` key, renders `{{config.name}}` placeholders (a whole-string placeholder keeps its JSON type), removes template metadata fields, sets `paused: !start`, validates as an agent job, and writes `<agent_jobs_dir>/<id>.json`. If the rendered job has a command, install waits for approval like create and returns `{id, action: 'install', status: 'waiting', key, until, start}`. Otherwise it installs directly and returns the public job entry with `start`.

`pause` and `resume` return a public job view without folder paths: `{id, job, source, paused, next_at, done}`. One-shot `create`, `change`, and `install` add `created`, `changed` with `previous_version`, or `start`. `list(s)` returns summaries `{id, name, version, digest, source, status, paused, next_at, done, trigger, steps}` where `status` is `done` when done, else `paused` or `active`, and `steps` are `id:type` strings. `get ID` returns the full normalized job. `delete` returns `{id, deleted: true}`.
