# Engine

`engine/index.js` owns runs, their snapshots and step checkpoints, workflow memory, run slots, crash recovery, missed-trigger handling and `serve`.

## Exports

- `init(s)` creates engine tables on `s.db`.
- `cancelRuns(s, id, source?)` closes waits for the job, marks waiting/queued/claiming runs `cancelled`, and asks live running loops to stop (`cancel_requested`). An optional `source` limits runs to that source. Returns the affected run ids. Removes `failed:<id>` and `missed:<id>` notices only when `source` is omitted.
- `run(s, id, given)` resolves inputs with `jobs.inputs`, starts a manual run with trigger `manual`, and waits locally until it is `waiting` or terminal. If the job already has a waiting run and its wait is approved, it resumes that run; if the wait is still waiting or another run is active, it throws `75`. It also throws `75` when every slot is busy.
- `history(s, id?, limit = 20)` returns run views newest first; with no id, all jobs.
- `serve(s)` acquires the exclusive `<data_dir>/serve.lock` (throws `75` if another live process holds it), recovers orphans, resumes approved waits, syncs and advances jobs, runs due jobs and releases the lock on shutdown. `waits.poll` and `reports.flush` each run as at most one background promise per tick, so a slow approval server or alert command never blocks scheduling; in-flight promises are settled during shutdown with the active runs, up to 5 seconds. `SIGTERM` sets exit code `143`, `SIGINT` sets `130`.

## Run view

```json
{
  "id": "uuid", "workflow_id": "job", "workflow_version": 1,
  "trigger": "manual", "source": "config",
  "state": "succeeded", "inputs": {},
  "steps": [{"id": "a", "type": "set", "state": "ok", "output": 1,
             "error": null, "retry_on_crash": "safe", "wait_key": null,
             "started_at": 0, "finished_at": 0}],
  "output": 1, "error": null, "wait_key": null, "wait_until": null,
  "created_at": 0, "started_at": 0, "updated_at": 0, "finished_at": 0
}
```

Run states are `claiming`, `running`, `waiting`, `queued`, `succeeded`, `failed`, `cancelled`. Step states are `running`, `waiting`, `ok`, `skipped`, `failed`, `cancelled`. `steps` is an array in job order. `output` is the last completed step output; skipped steps do not change it. A step returning `{skipped: true}` gets state `skipped`; a step returning `{key, until}` gets state `waiting` and releases its slot.

## Waits

The waiting run stores `wait_key` and does not hold a slot. While serving (or when `run` resumes), the engine reads `waits.status(key)`. `waiting` stays waiting; `approved` records the wait output as the step output and continues from the next step, claiming a slot if more steps remain; `denied` or `expired` fails the run with `<step type> <state>`. `cancelRuns` calls `waits.cancel(id)`.

## Slots and overlap

Slots are rows in `engine_slots` for slot numbers `0..max_parallel-1`, shared by manual runs in other processes and by `serve`. A slot is only reassigned after its owner PID is dead or its run reached a terminal/waiting state. Waiting runs release their slot. Overlap uses the job's `allow_overlap` when set, otherwise `config.allow_overlap`; when false, a job's active `claiming/running/waiting/queued` run cannot be duplicated. When a due schedule finds one active, that occurrence is skipped and the schedule advances without a storm. When true, a new run is permitted if a slot is free. A manual run returns error `75` if no slot is free.

## Snapshots and memory

- At run start the containing job folder is copied to `<data_dir>/runs/<run id>/src` (`.git` and the runs tree are excluded), and the normalized job definition and version are stored on the run. A waiting run resumes with its stored definition and snapshot; later edits to the job file do not change it. Relative job `cwd` resolves against the snapshot; absolute `cwd` is kept. Workflow memory is stored in `engine_memory` per source (`config` or `agent`) and `workflow_id`, so a config and agent job that share an id do not share memory; `ctx.memory` is loaded from SQLite at start and resume and saved after every step result or failure.

## Crash recovery

Each step is recorded as `running` before execution and its result plus `current_step_index` are committed in one transaction. On startup and every tick, runs whose `owner` is not active locally and whose PID is dead are recovered:

- `claiming`: marked `failed` with `interrupted before start`.
- `running` with a `running` step whose `retry_on_crash` is `safe` (default for non-`shell`/`mcp`/`approval` steps): returned to `queued` and retried from that step when a slot is free.
- `running` with a `never` step (default for `shell`, `mcp`, `approval`): step and run become `failed` with `interrupted; no blind repeat`.
- `running` with no step in flight: returned to `queued` and continued from `current_step_index`.

Slots of dead processes are reclaimed on the next slot claim. A failure in one run or job is isolated; other runs and due jobs continue.

## Missed triggers and cutoff

A due trigger is considered missed only when `serve` starts (first tick) or detects a tick gap over 30 seconds, and its planned time is more than 60 seconds before `now`. Missed times are skipped: `jobs.advance` moves the schedule from the planned time to the next future time, one persistent warning `missed:<job>` is set (`missed run at <ISO> for <job>`), and one warning is logged. Multiple missed occurrences do not stack. Due entries that are merely waiting for a free slot while `serve` stays awake are not classified as missed. A successful run of the job clears `missed:<job>` and `failed:<job>`; a failed run sets `failed:<job>`.
