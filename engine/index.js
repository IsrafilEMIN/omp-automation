import { randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeSync,
} from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fail } from '../core.js'
import * as jobs from '../jobs/index.js'
import * as waits from '../waits/index.js'
import * as reports from '../reports/index.js'
import { execute } from '../steps/index.js'

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])
const ACTIVE = `('claiming', 'running', 'waiting', 'queued')`
const TICK_MS = 250
const SLEEP_GAP_MS = 30_000
const MISSED_AFTER_MS = 60_000
const SHUTDOWN_GRACE_MS = 5_000
const LEASE_MS = 60_000

export function init(s) {
  s.db.exec('PRAGMA busy_timeout = 5000')
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS engine_runs (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL,
      trigger_kind TEXT NOT NULL,
      source TEXT,
      source_dir TEXT,
      snapshot_dir TEXT,
      definition_json TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      context_json TEXT NOT NULL,
      status TEXT NOT NULL,
      current_step_index INTEGER NOT NULL DEFAULT 0,
      slot INTEGER,
      owner TEXT,
      pid INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      wait_key TEXT,
      wait_until INTEGER,
      output_json TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER,
      heartbeat_at INTEGER,
      lease_until INTEGER
    );
    CREATE INDEX IF NOT EXISTS engine_runs_workflow ON engine_runs(workflow_id, status);
    CREATE TABLE IF NOT EXISTS engine_run_steps (
      run_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      step_id TEXT NOT NULL,
      type TEXT NOT NULL,
      state TEXT NOT NULL,
      retry_on_crash TEXT,
      started_at INTEGER,
      finished_at INTEGER,
      output_json TEXT,
      error TEXT,
      wait_key TEXT,
      PRIMARY KEY(run_id, step_index)
    );
    CREATE TABLE IF NOT EXISTS engine_slots (
      slot INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      pid INTEGER NOT NULL,
      lease_until INTEGER NOT NULL,
      claimed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS engine_memory (
      source TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(source, workflow_id, key)
    );
  `)
}

function tx(s, fn) {
  return s.db.transaction(fn).immediate()
}

function json(value, fallback = null) {
  if (value === null || value === undefined) return fallback
  try { return JSON.parse(value) } catch { return fallback }
}

function stringify(value) {
  if (value === undefined) return 'null'
  try { return JSON.stringify(value) } catch { return 'null' }
}

function message(error) {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return text.length > 16000 ? `${text.slice(0, 16000)}...` : text
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

function safeLog(s, level, run, block, text) {
  try { reports.log(s, level, run ?? null, block ?? null, text) } catch {}
}

function noticeFailed(s, workflowId, runId) {
  try {
    reports.notice(s, `failed:${workflowId}`, `run ${runId} of ${workflowId} failed`, `check: omp-automation history ${workflowId}`)
  } catch {}
}

function clearFailed(s, workflowId) {
  try { reports.clear(s, `failed:${workflowId}`) } catch {}
}

function noticeMissed(s, workflowId, plannedAt) {
  const when = new Date(plannedAt).toISOString()
  try {
    reports.notice(s, `missed:${workflowId}`, `missed run at ${when} for ${workflowId}`, `run: omp-automation run ${workflowId}`)
  } catch {}
  safeLog(s, 'warning', null, null, `missed run at ${when} for ${workflowId}`)
}

function maxSlots(s) {
  const value = Number(s.config.max_parallel)
  return Number.isSafeInteger(value) && value > 0 ? value : 4
}

function versionOf(job) {
  return Number.isSafeInteger(job?.version) && job.version > 0 ? job.version : 1
}

function triggerKind(job, manual) {
  if (manual) return 'manual'
  if (typeof job?.trigger === 'string') return job.trigger
  return job?.trigger?.type ?? 'schedule'
}

function retryOnCrash(step) {
  if (step?.retry_on_crash === 'safe' || step?.retry_on_crash === 'never') return step.retry_on_crash
  return ['shell', 'mcp', 'approval'].includes(step?.type) ? 'never' : 'safe'
}

function untilMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function memorySource(source) {
  return source === 'agent' ? 'agent' : 'config'
}

function loadMemory(s, source, workflowId) {
  const out = {}
  const where = memorySource(source)
  for (const row of s.db.prepare('SELECT key, value_json FROM engine_memory WHERE source = ? AND workflow_id = ?').all(where, workflowId)) {
    try { out[row.key] = JSON.parse(row.value_json) } catch { out[row.key] = null }
  }
  return out
}

function saveMemory(s, source, workflowId, memory, now) {
  if (!memory || typeof memory !== 'object' || Array.isArray(memory)) return
  const where = memorySource(source)
  const stmt = s.db.prepare(
    'INSERT INTO engine_memory(source, workflow_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?) '
    + 'ON CONFLICT(source, workflow_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
  )
  for (const [key, value] of Object.entries(memory)) stmt.run(where, workflowId, String(key), stringify(value), now)
}

function allowOverlapFor(s, job, entry) {
  if (typeof job?.allow_overlap === 'boolean') return job.allow_overlap
  if (typeof entry?.allow_overlap === 'boolean') return entry.allow_overlap
  return s.config?.allow_overlap === true
}

function declaredInputs(job) {
  return job?.inputs && typeof job.inputs === 'object' && !Array.isArray(job.inputs) && Object.keys(job.inputs).length > 0
}

function contextFor(s, run, memory) {
  const stored = json(run.context_json, {}) || {}
  const job = json(run.definition_json, {}) || {}
  const ctx = {
    run: {
      id: run.id,
      workflow_id: run.workflow_id,
      workflow_version: run.workflow_version,
      trigger: run.trigger_kind,
    },
    steps: stored.steps && typeof stored.steps === 'object' && !Array.isArray(stored.steps) ? stored.steps : {},
    memory: memory ?? loadMemory(s, run.source, run.workflow_id),
    last_output: stored.last_output,
  }
  if (declaredInputs(job)) ctx.inputs = json(run.inputs_json, {}) || {}
  return ctx
}

function stepView(row) {
  return {
    id: row.step_id,
    type: row.type,
    state: row.state,
    output: json(row.output_json, null),
    error: row.error ?? null,
    retry_on_crash: row.retry_on_crash ?? null,
    wait_key: row.wait_key ?? null,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
  }
}

function runView(s, row) {
  if (!row) return null
  const steps = s.db.prepare('SELECT * FROM engine_run_steps WHERE run_id = ? ORDER BY step_index').all(row.id).map(stepView)
  return {
    id: row.id,
    workflow_id: row.workflow_id,
    workflow_version: row.workflow_version,
    trigger: row.trigger_kind,
    source: row.source ?? null,
    state: row.status,
    inputs: json(row.inputs_json, {}) || {},
    steps,
    output: json(row.output_json, null),
    error: row.error ?? null,
    wait_key: row.wait_key ?? null,
    wait_until: row.wait_until ?? null,
    created_at: row.created_at,
    started_at: row.started_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at ?? null,
  }
}

function getRun(s, id) {
  return s.db.prepare('SELECT * FROM engine_runs WHERE id = ?').get(id)
}

function requireRunView(s, id) {
  const view = runView(s, getRun(s, id))
  if (!view) fail(70, `run ${id} is missing`)
  return view
}

function cleanupSlotsInTx(s) {
  const rows = s.db.prepare('SELECT * FROM engine_slots').all()
  const del = s.db.prepare('DELETE FROM engine_slots WHERE slot = ?')
  for (const row of rows) {
    const run = s.db.prepare('SELECT id, status, pid FROM engine_runs WHERE id = ?').get(row.run_id)
    if (!run) { del.run(row.slot); continue }
    if (TERMINAL.has(run.status)) { del.run(row.slot); continue }
    if (!pidAlive(row.pid)) del.run(row.slot)
  }
}

function freeSlotInTx(s) {
  cleanupSlotsInTx(s)
  const used = new Set(s.db.prepare('SELECT slot FROM engine_slots').all().map(row => row.slot))
  for (let slot = 0; slot < maxSlots(s); slot++) if (!used.has(slot)) return slot
  return null
}

function insertSlot(s, slot, runId, owner, now) {
  s.db.prepare(
    'INSERT INTO engine_slots(slot, run_id, owner, pid, lease_until, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(slot, runId, owner, process.pid, now + LEASE_MS, now)
}

function activeRunFor(s, workflowId, source) {
  const sourceFilter = source ? ' AND source = ?' : ''
  const args = source ? [workflowId, source] : [workflowId]
  return s.db.prepare(
    `SELECT id, status, source FROM engine_runs WHERE workflow_id = ? AND status IN ${ACTIVE}${sourceFilter} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(...args)
}

function initialContext() {
  return JSON.stringify({ steps: {} })
}

function createRunInTx(s, entry, inputs, manual, now, owner) {
  const job = entry.job
  const id = randomUUID()
  const source = entry.source ?? 'config'
  const allowOverlap = allowOverlapFor(s, job, entry)
  if (!allowOverlap) {
    const active = activeRunFor(s, job.id)
    if (active) return { conflict: active }
  }
  const slot = freeSlotInTx(s)
  if (slot === null) return { busy: true }
  const kind = triggerKind(job, manual)
  const status = manual ? 'running' : 'claiming'
  s.db.prepare(
    `INSERT INTO engine_runs(
      id, workflow_id, workflow_version, trigger_kind, source, source_dir, snapshot_dir,
      definition_json, inputs_json, context_json, status, current_step_index, slot,
      owner, pid, cancel_requested, created_at, started_at, updated_at, heartbeat_at, lease_until
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
  ).run(
    id, job.id, versionOf(job), kind, source, entry.dir ?? null, null,
    stringify(job), stringify(inputs), initialContext(), status, slot,
    owner, process.pid, now, now, now, now, now + LEASE_MS,
  )
  insertSlot(s, slot, id, owner, now)
  return { id, owner, slot }
}

function copyTree(src, dst, skipRoots) {
  mkdirSync(dst, { recursive: true })
  for (const name of readdirSync(src)) {
    if (name === '.git') continue
    const from = join(src, name)
    const to = join(dst, name)
    const absolute = resolve(from)
    if (skipRoots.some(root => absolute === root || absolute.startsWith(root + sep))) continue
    const stat = lstatSync(from)
    if (stat.isDirectory()) {
      copyTree(from, to, skipRoots)
    } else if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(from), to)
    } else if (stat.isFile()) {
      copyFileSync(from, to)
      try { chmodSync(to, stat.mode & 0o777) } catch {}
    }
  }
}

function snapshotJob(s, entry, runId) {
  if (!entry.dir || !existsSync(entry.dir)) throw new Error('job source folder is missing')
  const runsRoot = resolve(s.config.data_dir, 'runs')
  const root = join(runsRoot, runId)
  const dest = join(root, 'src')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  copyTree(entry.dir, dest, [runsRoot])
  return dest
}

function jobCwd(snapshotDir, job) {
  if (!job?.cwd) return snapshotDir
  return isAbsolute(job.cwd) ? job.cwd : resolve(snapshotDir, job.cwd)
}

function checkpointRunningStep(s, runId, owner, index, step, now) {
  return tx(s, () => {
    const run = getRun(s, runId)
    if (!run || run.status !== 'running' || run.owner !== owner || run.cancel_requested) return { stop: true }
    const existing = s.db.prepare('SELECT * FROM engine_run_steps WHERE run_id = ? AND step_index = ?').get(runId, index)
    if (existing && existing.state !== 'running') return { broken: true }
    if (existing) {
      s.db.prepare(
        'UPDATE engine_run_steps SET step_id = ?, type = ?, state = ?, retry_on_crash = ?, started_at = ?, finished_at = NULL, output_json = NULL, error = NULL, wait_key = NULL '
        + 'WHERE run_id = ? AND step_index = ?',
      ).run(step.id, step.type, 'running', retryOnCrash(step), now, runId, index)
    } else {
      s.db.prepare(
        'INSERT INTO engine_run_steps(run_id, step_index, step_id, type, state, retry_on_crash, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(runId, index, step.id, step.type, 'running', retryOnCrash(step), now)
    }
    return { ok: true }
  })
}

function finishCancelledInTx(s, row, now) {
  s.db.prepare(
    "UPDATE engine_run_steps SET state = 'cancelled', finished_at = ?, error = 'cancelled' WHERE run_id = ? AND state IN ('waiting', 'running')",
  ).run(now, row.id)
  s.db.prepare(
    "UPDATE engine_runs SET status = 'cancelled', error = NULL, wait_key = NULL, wait_until = NULL, owner = NULL, pid = NULL, slot = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
    + "WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')",
  ).run(now, now, row.id)
  s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(row.id)
}

function finishCancelled(s, runId, owner, force = false) {
  return tx(s, () => {
    const row = getRun(s, runId)
    if (!row || TERMINAL.has(row.status)) return false
    if (!force && row.status === 'running' && row.owner !== owner) return false
    finishCancelledInTx(s, row, Date.now())
    return true
  })
}

function failStepAndRun(s, runId, owner, index, text, ctx, now) {
  return tx(s, () => {
    const run = getRun(s, runId)
    if (!run || run.status !== 'running' || run.owner !== owner) return false
    if (ctx) saveMemory(s, run.source, run.workflow_id, ctx.memory, now)
    s.db.prepare(
      "UPDATE engine_run_steps SET state = 'failed', finished_at = ?, error = ?, output_json = NULL, wait_key = NULL WHERE run_id = ? AND step_index = ?",
    ).run(now, text, runId, index)
    s.db.prepare(
      "UPDATE engine_runs SET status = 'failed', error = ?, output_json = NULL, owner = NULL, pid = NULL, slot = NULL, current_step_index = ?, context_json = ?, wait_key = NULL, wait_until = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
      + 'WHERE id = ? AND status = ? AND owner = ?',
    ).run(
      text, index, ctx ? JSON.stringify({ steps: ctx.steps, last_output: ctx.last_output }) : run.context_json,
      now, now, runId, 'running', owner,
    )
    s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(runId)
    return true
  })
}

function failWaiting(s, runId, key, state, kind, now) {
  const changed = tx(s, () => {
    const run = getRun(s, runId)
    if (!run || run.status !== 'waiting' || run.wait_key !== key) return null
    const index = run.current_step_index
    const stepRow = s.db.prepare('SELECT type FROM engine_run_steps WHERE run_id = ? AND step_index = ?').get(runId, index)
    const label = kind && kind !== 'wait' ? kind : stepRow?.type || 'wait'
    const cause = `${label} ${state}`
    s.db.prepare(
      "UPDATE engine_run_steps SET state = 'failed', finished_at = ?, error = ?, wait_key = NULL WHERE run_id = ? AND step_index = ?",
    ).run(now, cause, runId, index)
    s.db.prepare(
      "UPDATE engine_runs SET status = 'failed', error = ?, output_json = NULL, wait_key = NULL, wait_until = NULL, owner = NULL, pid = NULL, slot = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
      + 'WHERE id = ? AND status = ? AND wait_key IS ?',
    ).run(cause, now, now, runId, 'waiting', key)
    s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(runId)
    return run
  })
  if (!changed) return null
  safeLog(s, 'error', runId, null, 'run failed')
  noticeFailed(s, changed.workflow_id, runId)
  return changed
}

function successSideEffects(s, workflowId, runId) {
  clearFailed(s, workflowId)
  try { reports.clear(s, `missed:${workflowId}`) } catch {}
  safeLog(s, 'info', runId, null, 'run succeeded')
}

function completeWaitingAndClaimSlot(s, runId, key, status, now) {
  const result = tx(s, () => {
    const run = getRun(s, runId)
    if (!run || run.status !== 'waiting' || run.wait_key !== key) return { stale: true }
    const index = run.current_step_index
    const stepRow = s.db.prepare('SELECT * FROM engine_run_steps WHERE run_id = ? AND step_index = ?').get(runId, index)
    if (!stepRow || stepRow.state !== 'waiting') return { broken: true }
    const job = json(run.definition_json, {}) || {}
    const steps = Array.isArray(job.steps) ? job.steps : []
    const stored = json(run.context_json, {}) || {}
    const memory = loadMemory(s, run.source, run.workflow_id)
    const ctx = {
      run: { id: run.id, workflow_id: run.workflow_id, workflow_version: run.workflow_version, trigger: run.trigger_kind },
      steps: stored.steps && typeof stored.steps === 'object' && !Array.isArray(stored.steps) ? stored.steps : {},
      memory,
      last_output: stored.last_output,
    }
    if (declaredInputs(job)) ctx.inputs = json(run.inputs_json, {}) || {}
    const output = status.output === undefined ? null : status.output
    ctx.steps[stepRow.step_id] = output
    ctx.last_output = output
    const nextIndex = index + 1
    const contextJson = JSON.stringify({ steps: ctx.steps, last_output: ctx.last_output })
    if (nextIndex >= steps.length) {
      s.db.prepare(
        "UPDATE engine_run_steps SET state = 'ok', output_json = ?, error = NULL, wait_key = NULL, finished_at = ? WHERE run_id = ? AND step_index = ?",
      ).run(stringify(output), now, runId, index)
      s.db.prepare(
        "UPDATE engine_runs SET status = 'succeeded', current_step_index = ?, context_json = ?, output_json = ?, error = NULL, wait_key = NULL, wait_until = NULL, owner = NULL, pid = NULL, slot = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
        + "WHERE id = ? AND status = 'waiting'",
      ).run(nextIndex, contextJson, stringify(ctx.last_output), now, now, runId)
      s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(runId)
      return { finished: true, run }
    }
    const slot = freeSlotInTx(s)
    if (slot === null) return { busy: true }
    const owner = randomUUID()
    s.db.prepare(
      "UPDATE engine_run_steps SET state = 'ok', output_json = ?, error = NULL, wait_key = NULL, finished_at = ? WHERE run_id = ? AND step_index = ?",
    ).run(stringify(output), now, runId, index)
    s.db.prepare(
      "UPDATE engine_runs SET status = 'running', current_step_index = ?, context_json = ?, wait_key = NULL, wait_until = NULL, owner = ?, pid = ?, slot = ?, updated_at = ?, heartbeat_at = ?, lease_until = ?, cancel_requested = 0 "
      + "WHERE id = ? AND status = 'waiting'",
    ).run(nextIndex, contextJson, owner, process.pid, slot, now, now, now + LEASE_MS, runId)
    insertSlot(s, slot, runId, owner, now)
    return { finished: false, owner, slot, run }
  })
  if (result.finished) successSideEffects(s, result.run.workflow_id, runId)
  return result
}

function fullFailure(s, runId, owner, text) {
  const now = Date.now()
  const changed = tx(s, () => {
    const run = getRun(s, runId)
    if (!run || run.status !== 'running' || (owner && run.owner !== owner)) return null
    s.db.prepare(
      "UPDATE engine_run_steps SET state = 'failed', finished_at = ?, error = ? WHERE run_id = ? AND state = 'running'",
    ).run(now, text, runId)
    s.db.prepare(
      "UPDATE engine_runs SET status = 'failed', error = ?, output_json = NULL, owner = NULL, pid = NULL, slot = NULL, wait_key = NULL, wait_until = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
      + "WHERE id = ? AND status = 'running'",
    ).run(text, now, now, runId)
    s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(runId)
    return run
  })
  if (changed) {
    safeLog(s, 'error', runId, null, 'run crashed')
    noticeFailed(s, changed.workflow_id, runId)
  }
}

function completeStep(s, runId, owner, index, ctx, options) {
  return tx(s, () => {
    const run = getRun(s, runId)
    if (!run || run.status !== 'running' || run.owner !== owner) return { failed: true }
    const now = options.now
    if (run.cancel_requested) {
      finishCancelledInTx(s, run, now)
      return { cancelled: true, run }
    }
    saveMemory(s, run.source, run.workflow_id, ctx.memory, now)
    const contextJson = JSON.stringify({ steps: ctx.steps, last_output: ctx.last_output })
    if (options.wait) {
      s.db.prepare(
        "UPDATE engine_run_steps SET state = 'waiting', output_json = NULL, error = NULL, wait_key = ?, finished_at = NULL WHERE run_id = ? AND step_index = ?",
      ).run(options.key, runId, index)
      s.db.prepare(
        "UPDATE engine_runs SET status = 'waiting', current_step_index = ?, context_json = ?, wait_key = ?, wait_until = ?, owner = NULL, pid = NULL, slot = NULL, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
        + "WHERE id = ? AND status = 'running' AND owner = ?",
      ).run(index, contextJson, options.key, options.until, now, runId, owner)
      s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(runId)
      return { waiting: true, run }
    }
    const nextIndex = index + 1
    const stepOutput = options.output === null || options.output === undefined ? null : stringify(options.output)
    if (options.last) {
      s.db.prepare(
        "UPDATE engine_run_steps SET state = ?, output_json = ?, error = NULL, wait_key = NULL, finished_at = ? WHERE run_id = ? AND step_index = ?",
      ).run(options.state, stepOutput, now, runId, index)
      s.db.prepare(
        "UPDATE engine_runs SET status = 'succeeded', current_step_index = ?, context_json = ?, output_json = ?, error = NULL, owner = NULL, pid = NULL, slot = NULL, wait_key = NULL, wait_until = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
        + "WHERE id = ? AND status = 'running' AND owner = ?",
      ).run(nextIndex, contextJson, stringify(ctx.last_output), now, now, runId, owner)
      s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(runId)
      return { succeeded: true, run }
    }
    s.db.prepare(
      "UPDATE engine_run_steps SET state = ?, output_json = ?, error = NULL, wait_key = NULL, finished_at = ? WHERE run_id = ? AND step_index = ?",
    ).run(options.state, stepOutput, now, runId, index)
    s.db.prepare(
      "UPDATE engine_runs SET current_step_index = ?, context_json = ?, updated_at = ? WHERE id = ? AND status = 'running' AND owner = ?",
    ).run(nextIndex, contextJson, now, runId, owner)
    return { continued: true, run }
  })
}

async function executeRun(s, runId, owner) {
  const heartbeat = setInterval(() => {
    try {
      const now = Date.now()
      s.db.prepare(
        "UPDATE engine_runs SET heartbeat_at = ?, lease_until = ? WHERE id = ? AND owner = ? AND status = 'running'",
      ).run(now, now + LEASE_MS, runId, owner)
      s.db.prepare('UPDATE engine_slots SET lease_until = ? WHERE run_id = ? AND owner = ?').run(now + LEASE_MS, runId, owner)
    } catch {}
  }, 5_000)
  heartbeat.unref?.()
  try {
    while (true) {
      const run = getRun(s, runId)
      if (!run || run.status !== 'running' || run.owner !== owner) return
      if (run.cancel_requested) {
        if (finishCancelled(s, runId, owner)) safeLog(s, 'warning', runId, null, 'run cancelled')
        return
      }
      const job = json(run.definition_json, {}) || {}
      const steps = Array.isArray(job.steps) ? job.steps : []
      const index = run.current_step_index
      if (index >= steps.length) {
        const now = Date.now()
        const finished = tx(s, () => {
          const current = getRun(s, runId)
          if (!current || current.status !== 'running' || current.owner !== owner) return null
          if (current.cancel_requested) {
            finishCancelledInTx(s, current, now)
            return { cancelled: true, run: current }
          }
          const ctx = contextFor(s, current)
          s.db.prepare(
            "UPDATE engine_runs SET status = 'succeeded', current_step_index = ?, context_json = ?, output_json = ?, error = NULL, owner = NULL, pid = NULL, slot = NULL, wait_key = NULL, wait_until = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
            + "WHERE id = ? AND status = 'running' AND owner = ?",
          ).run(index, JSON.stringify({ steps: ctx.steps, last_output: ctx.last_output }), stringify(ctx.last_output), now, now, runId, owner)
          s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(runId)
          return { succeeded: true, run: current }
        })
        if (finished?.succeeded) successSideEffects(s, finished.run.workflow_id, runId)
        else if (finished?.cancelled) safeLog(s, 'warning', runId, null, 'run cancelled')
        return
      }
      const step = steps[index]
      const now = Date.now()
      const checked = checkpointRunningStep(s, runId, owner, index, step, now)
      if (!checked.ok) {
        if (checked.broken) fullFailure(s, runId, owner, `step ${step.id} checkpoint is inconsistent`)
        else {
          const current = getRun(s, runId)
          if (current?.status === 'running' && current.cancel_requested && current.owner === owner) {
            if (finishCancelled(s, runId, owner)) safeLog(s, 'warning', runId, null, 'run cancelled')
          }
        }
        return
      }
      const ctx = contextFor(s, run)
      const cwd = jobCwd(run.snapshot_dir, job)
      const timeoutMs = step.timeout_ms ?? job.timeout_ms
      let result
      try {
        result = await execute(s, step, ctx, cwd, timeoutMs, run.source)
      } catch (error) {
        const current = getRun(s, runId)
        if (current?.status === 'running' && current.owner === owner && current.cancel_requested) {
          if (finishCancelled(s, runId, owner)) safeLog(s, 'warning', runId, null, 'run cancelled')
          return
        }
        const text = message(error)
        const failed = failStepAndRun(s, runId, owner, index, text, ctx, Date.now())
        if (failed) {
          safeLog(s, 'error', runId, step.id, 'step failed')
          noticeFailed(s, run.workflow_id, runId)
        }
        return
      }
      const doneAt = Date.now()
      const latest = getRun(s, runId)
      if (!latest || latest.status !== 'running' || latest.owner !== owner) return
      if (latest.cancel_requested) {
        if (result && typeof result === 'object' && typeof result.key === 'string') {
          try { waits.cancel(s, latest.workflow_id) } catch {}
        }
        if (finishCancelled(s, runId, owner)) safeLog(s, 'warning', runId, null, 'run cancelled')
        return
      }
      if (!result || typeof result !== 'object') {
        const text = `step ${step.id} returned an invalid result`
        if (failStepAndRun(s, runId, owner, index, text, ctx, doneAt)) {
          safeLog(s, 'error', runId, step.id, 'step failed')
          noticeFailed(s, latest.workflow_id, runId)
        }
        return
      }
      if (result.skipped === true) {
        const outcome = completeStep(s, runId, owner, index, ctx, {
          state: 'skipped', output: null, wait: false, last: index + 1 >= steps.length, now: doneAt,
        })
        if (outcome?.failed) { noticeFailed(s, latest.workflow_id, runId); return }
        if (outcome?.cancelled) { safeLog(s, 'warning', runId, null, 'run cancelled'); return }
        if (outcome?.succeeded) { successSideEffects(s, latest.workflow_id, runId); return }
        continue
      }
      if (Object.prototype.hasOwnProperty.call(result, 'key')) {
        if (typeof result.key !== 'string' || !result.key) {
          const text = `step ${step.id} returned an invalid wait key`
          if (failStepAndRun(s, runId, owner, index, text, ctx, doneAt)) {
            safeLog(s, 'error', runId, step.id, 'step failed')
            noticeFailed(s, latest.workflow_id, runId)
          }
          return
        }
        const waitUntil = untilMs(result.until)
        completeStep(s, runId, owner, index, ctx, {
          state: 'waiting', output: null, wait: true, key: result.key, until: waitUntil, last: false, now: doneAt,
        })
        return
      }
      const output = Object.prototype.hasOwnProperty.call(result, 'output') ? result.output : null
      ctx.steps[step.id] = output === undefined ? null : output
      ctx.last_output = ctx.steps[step.id]
      const outcome = completeStep(s, runId, owner, index, ctx, {
        state: 'ok', output: ctx.steps[step.id], wait: false, last: index + 1 >= steps.length, now: doneAt,
      })
      if (outcome?.failed) { noticeFailed(s, latest.workflow_id, runId); return }
      if (outcome?.cancelled) { safeLog(s, 'warning', runId, null, 'run cancelled'); return }
      if (outcome?.succeeded) { successSideEffects(s, latest.workflow_id, runId); return }
    }
  } catch (error) {
    try { fullFailure(s, runId, owner, message(error)) } catch {}
  } finally {
    clearInterval(heartbeat)
  }
}

function launch(s, runId, owner) {
  return executeRun(s, runId, owner).catch(error => {
    try { fullFailure(s, runId, owner, message(error)) } catch {}
  })
}

function claimQueued(s, runId, now) {
  return tx(s, () => {
    const run = getRun(s, runId)
    if (!run || run.status !== 'queued') return { stale: true }
    if (run.cancel_requested) {
      finishCancelledInTx(s, run, now)
      return { cancelled: true }
    }
    const slot = freeSlotInTx(s)
    if (slot === null) return { busy: true }
    const owner = randomUUID()
    s.db.prepare(
      "UPDATE engine_runs SET status = 'running', slot = ?, owner = ?, pid = ?, updated_at = ?, heartbeat_at = ?, lease_until = ? "
      + "WHERE id = ? AND status = 'queued'",
    ).run(slot, owner, process.pid, now, now, now + LEASE_MS, runId)
    insertSlot(s, slot, runId, owner, now)
    return { owner, slot, run }
  })
}

function recoverOrphans(s, now, activeIds) {
  const rows = s.db.prepare("SELECT * FROM engine_runs WHERE status IN ('running', 'claiming')").all()
  for (const row of rows) {
    if (activeIds.has(row.id)) continue
    if (row.pid && pidAlive(row.pid)) continue
    if (row.status === 'claiming') {
      const changed = tx(s, () => {
        const current = getRun(s, row.id)
        if (!current || current.status !== 'claiming') return null
        const text = 'interrupted before start'
        s.db.prepare(
          "UPDATE engine_runs SET status = 'failed', error = ?, owner = NULL, pid = NULL, slot = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
          + "WHERE id = ? AND status = 'claiming'",
        ).run(text, now, now, row.id)
        s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(row.id)
        return current
      })
      if (changed) {
        safeLog(s, 'error', row.id, null, 'run interrupted')
        noticeFailed(s, changed.workflow_id, row.id)
      }
      continue
    }
    const outcome = tx(s, () => {
      const current = getRun(s, row.id)
      if (!current || current.status !== 'running') return null
      const runningSteps = s.db.prepare("SELECT * FROM engine_run_steps WHERE run_id = ? AND state = 'running'").all(row.id)
      if (!runningSteps.length && (!current.snapshot_dir || !existsSync(current.snapshot_dir))) {
        const text = 'interrupted before start'
        s.db.prepare(
          "UPDATE engine_runs SET status = 'failed', error = ?, output_json = NULL, owner = NULL, pid = NULL, slot = NULL, wait_key = NULL, wait_until = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
          + "WHERE id = ? AND status = 'running'",
        ).run(text, now, now, row.id)
        s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(row.id)
        return { failed: true, run: current }
      }
      const unsafe = runningSteps.find(item => item.retry_on_crash !== 'safe')
      if (unsafe) {
        const text = 'interrupted; no blind repeat'
        s.db.prepare(
          "UPDATE engine_run_steps SET state = 'failed', finished_at = ?, error = ? WHERE run_id = ? AND state = 'running'",
        ).run(now, text, row.id)
        s.db.prepare(
          "UPDATE engine_runs SET status = 'failed', error = ?, output_json = NULL, owner = NULL, pid = NULL, slot = NULL, wait_key = NULL, wait_until = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
          + "WHERE id = ? AND status = 'running'",
        ).run(text, now, now, row.id)
        s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(row.id)
        return { failed: true, run: current }
      }
      s.db.prepare(
        "UPDATE engine_runs SET status = 'queued', owner = NULL, pid = NULL, slot = NULL, wait_key = NULL, wait_until = NULL, updated_at = ?, heartbeat_at = NULL, lease_until = NULL "
        + "WHERE id = ? AND status = 'running'",
      ).run(now, row.id)
      s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(row.id)
      return { queued: true, run: current }
    })
    if (outcome?.failed) {
      safeLog(s, 'error', row.id, null, 'run interrupted')
      noticeFailed(s, outcome.run.workflow_id, row.id)
    } else if (outcome?.queued) {
      safeLog(s, 'warning', row.id, null, 'run recovered after interruption')
    }
  }
}

function scanWaiting(s, activeIds, starts) {
  const rows = s.db.prepare("SELECT * FROM engine_runs WHERE status = 'waiting' ORDER BY created_at, rowid").all()
  for (const row of rows) {
    if (!row.wait_key) {
      const now = Date.now()
      const changed = tx(s, () => {
        const current = getRun(s, row.id)
        if (!current || current.status !== 'waiting') return null
        s.db.prepare("UPDATE engine_run_steps SET state = 'failed', finished_at = ?, error = 'wait record missing' WHERE run_id = ? AND state = 'waiting'").run(now, row.id)
        s.db.prepare(
          "UPDATE engine_runs SET status = 'failed', error = 'wait record missing', output_json = NULL, owner = NULL, pid = NULL, slot = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'waiting'",
        ).run(now, now, row.id)
        return current
      })
      if (changed) { safeLog(s, 'error', row.id, null, 'run failed'); noticeFailed(s, changed.workflow_id, row.id) }
      continue
    }
    let status
    try { status = waits.status(s, row.wait_key) } catch {
      failWaiting(s, row.id, row.wait_key, 'missing', 'wait', Date.now())
      continue
    }
    if (!status || status.state === 'waiting') continue
    if (status.state === 'approved' || status.state === 'done') {
      const result = completeWaitingAndClaimSlot(s, row.id, row.wait_key, status, Date.now())
      if (result?.owner) starts.push({ id: row.id, owner: result.owner })
      continue
    }
    if (status.state === 'cancelled') {
      if (finishCancelled(s, row.id, null, true)) safeLog(s, 'warning', row.id, null, 'run cancelled')
      continue
    }
    failWaiting(s, row.id, row.wait_key, status.state || 'ended', status.kind || 'wait', Date.now())
  }
}

function listEntries(s) {
  try { return jobs.sync(s) } catch {
    safeLog(s, 'error', null, null, 'job sync failed')
    return null
  }
}

function findEntry(s, id) {
  const entries = listEntries(s)
  if (entries === null) fail(75, 'jobs are not available right now')
  const entry = entries.find(item => item?.job?.id === id)
  if (!entry || !entry.job) fail(78, `unknown job ${id}`)
  return entry
}

export async function run(s, id, given = {}) {
  if (typeof id !== 'string' || !id) fail(78, 'job id is required')
  const entry = findEntry(s, id)
  const job = entry.job
  const allowOverlap = allowOverlapFor(s, job, entry)
  if (!allowOverlap) {
    const active = activeRunFor(s, id, null)
    if (active) {
      if (active.status === 'waiting') {
        const waiting = getRun(s, active.id)
        let status
        try { status = waits.status(s, waiting.wait_key) } catch {
          failWaiting(s, waiting.id, waiting.wait_key, 'missing', 'wait', Date.now())
          return requireRunView(s, waiting.id)
        }
        if (status?.state === 'approved' || status?.state === 'done') {
          const claimed = completeWaitingAndClaimSlot(s, waiting.id, waiting.wait_key, status, Date.now())
          if (claimed.finished) return requireRunView(s, waiting.id)
          if (claimed.owner) {
            await launch(s, waiting.id, claimed.owner)
            return requireRunView(s, waiting.id)
          }
          if (claimed.broken || claimed.stale) fail(75, `run ${waiting.id} could not resume`)
          fail(75, 'all run slots are busy; try again later')
        }
        if (status && (status.state === 'denied' || status.state === 'expired' || status.state === 'cancelled')) {
          if (status.state === 'cancelled') {
            failWaiting(s, waiting.id, waiting.wait_key, 'cancelled', status.kind || 'wait', Date.now())
            finishCancelled(s, waiting.id, null, true)
          } else {
            failWaiting(s, waiting.id, waiting.wait_key, status.state, status.kind || 'wait', Date.now())
          }
          return requireRunView(s, waiting.id)
        }
        fail(75, `run ${waiting.id} of ${id} is waiting`)
      }
      fail(75, `run ${active.id} of ${id} is still ${active.status}`)
    }
  }
  const inputs = jobs.inputs(job, given ?? {})
  const owner = randomUUID()
  const now = Date.now()
  let created
  try {
    created = tx(s, () => createRunInTx(s, entry, inputs, true, now, owner))
  } catch (error) {
    if (error?.code === 'SQLITE_BUSY') fail(75, 'the automation database is busy')
    throw error
  }
  if (created.busy) fail(75, 'all run slots are busy; try again later')
  if (created.conflict) fail(75, `run ${created.conflict.id} of ${id} is still ${created.conflict.status}`)
  try {
    const snapshot = snapshotJob(s, entry, created.id)
    s.db.prepare('UPDATE engine_runs SET snapshot_dir = ?, updated_at = ? WHERE id = ? AND owner = ?').run(snapshot, Date.now(), created.id, owner)
  } catch (error) {
    const text = `snapshot failed: ${message(error)}`
    if (failStepAndRun(s, created.id, owner, 0, text, null, Date.now())) {
      safeLog(s, 'error', created.id, null, 'snapshot failed')
      noticeFailed(s, job.id, created.id)
    }
    return requireRunView(s, created.id)
  }
  await launch(s, created.id, owner)
  return requireRunView(s, created.id)
}

export function cancelRuns(s, id, source) {
  const cancelled = []
  let rows = s.db.prepare(
    `SELECT * FROM engine_runs WHERE workflow_id = ? AND status IN ${ACTIVE}${source ? ' AND source = ?' : ''} ORDER BY created_at, rowid`,
  ).all(...(source ? [id, source] : [id]))
  if (rows.length || !source) {
    try { waits.cancel(s, id) } catch {}
  }
  for (const row of rows) {
    if (row.status === 'running' && row.pid && pidAlive(row.pid)) {
      const changed = s.db.prepare(
        "UPDATE engine_runs SET cancel_requested = 1, updated_at = ? WHERE id = ? AND status = 'running'",
      ).run(Date.now(), row.id).changes
      if (Number(changed) > 0) cancelled.push(row.id)
      continue
    }
    const changed = tx(s, () => {
      const current = getRun(s, row.id)
      if (!current || TERMINAL.has(current.status)) return false
      finishCancelledInTx(s, current, Date.now())
      return true
    })
    if (changed) cancelled.push(row.id)
  }
  if (!source) {
    try { reports.clear(s, `failed:${id}`) } catch {}
    try { reports.clear(s, `missed:${id}`) } catch {}
  }
  return cancelled
}

export function history(s, id, limit = 20) {
  let count = limit
  if (count === undefined || count === null) count = 20
  if (!Number.isSafeInteger(count) || count < 0) fail(78, 'history limit must be a non-negative integer')
  const rows = id
    ? s.db.prepare('SELECT * FROM engine_runs WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(id, count)
    : s.db.prepare('SELECT * FROM engine_runs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(count)
  return rows.map(row => runView(s, row))
}

function acquireLock(s) {
  mkdirSync(s.config.data_dir, { recursive: true, mode: 0o700 })
  const path = join(s.config.data_dir, 'serve.lock')
  const token = randomUUID()
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, token, started_at: Date.now() }))
        try { fsyncSync(fd) } catch {}
      } finally { closeSync(fd) }
      return { path, token }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let existing = null
      try { existing = JSON.parse(readFileSync(path, 'utf8')) } catch {}
      if (existing && Number.isSafeInteger(existing.pid) && existing.pid > 0) {
        if (existing.pid === process.pid || pidAlive(existing.pid)) fail(75, 'another serve process is already running')
      } else {
        let age = 0
        try { age = Date.now() - statSync(path).mtimeMs } catch {}
        if (age < 5_000) fail(75, 'another serve process is starting')
      }
      try { unlinkSync(path) } catch {}
    }
  }
  fail(75, 'could not acquire the serve lock')
}

function releaseLock(lock) {
  try {
    const existing = JSON.parse(readFileSync(lock.path, 'utf8'))
    if (existing?.token === lock.token) unlinkSync(lock.path)
  } catch {}
}

async function settleWithin(promises, ms) {
  let timer
  let done = false
  try {
    await Promise.race([
      Promise.allSettled(promises).then(() => { done = true }),
      new Promise(resolve => { timer = setTimeout(resolve, ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
  return done
}

function stopOnSignals() {
  let stopped = false
  let resolveStop
  const promise = new Promise(resolve => { resolveStop = resolve })
  const onTerm = () => shutdown(143)
  const onInt = () => shutdown(130)
  function shutdown(code) {
    if (stopped) return
    stopped = true
    process.exitCode = code
    resolveStop(code)
  }
  process.on('SIGTERM', onTerm)
  process.on('SIGINT', onInt)
  return {
    promise,
    cleanup() {
      process.removeListener('SIGTERM', onTerm)
      process.removeListener('SIGINT', onInt)
    },
  }
}

export async function serve(s) {
  const lock = acquireLock(s)
  const active = new Map()
  const signals = stopOnSignals()
  let stopping = false
  let ticking = false
  let tickPromise = null
  let firstTick = true
  let lastTickAt = 0
  let pollPromise = null
  let flushPromise = null

  const kickPoll = () => {
    if (pollPromise) return
    pollPromise = Promise.resolve()
      .then(() => waits.poll(s))
      .catch(() => safeLog(s, 'error', null, null, 'wait poll failed'))
      .finally(() => { pollPromise = null })
  }
  const kickFlush = () => {
    if (flushPromise) return
    flushPromise = Promise.resolve()
      .then(() => reports.flush(s))
      .catch(() => safeLog(s, 'error', null, null, 'alert flush failed'))
      .finally(() => { flushPromise = null })
  }

  const track = (runId, owner) => {
    const promise = launch(s, runId, owner).finally(() => {
      if (active.get(runId) === promise) active.delete(runId)
    })
    active.set(runId, promise)
    return promise
  }

  const tick = async () => {
    if (stopping || ticking) return
    ticking = true
    tickPromise = (async () => {
      const now = Date.now()
      const woke = firstTick || (lastTickAt > 0 && now - lastTickAt > SLEEP_GAP_MS)
      try {
        kickPoll()
        const entries = listEntries(s)
        recoverOrphans(s, now, new Set(active.keys()))
        const starts = []
        scanWaiting(s, new Set(active.keys()), starts)
        for (const item of starts) if (!active.has(item.id)) track(item.id, item.owner)
        const queued = s.db.prepare("SELECT id FROM engine_runs WHERE status = 'queued' ORDER BY created_at, rowid").all()
        for (const row of queued) {
          if (stopping || active.has(row.id)) continue
          const claimed = claimQueued(s, row.id, Date.now())
          if (claimed.busy) break
          if (claimed.cancelled) { safeLog(s, 'warning', row.id, null, 'run cancelled'); continue }
          if (claimed.owner) track(row.id, claimed.owner)
        }
        if (entries) scheduleDue(s, entries, now, woke, active, track)
        kickFlush()
      } catch {
        safeLog(s, 'error', null, null, 'serve tick failed')
      } finally {
        firstTick = false
        lastTickAt = Date.now()
      }
    })()
    try { await tickPromise } finally {
      ticking = false
      tickPromise = null
    }
  }

  const timer = setInterval(() => { void tick() }, TICK_MS)
  await tick()
  const stopCode = await signals.promise
  stopping = true
  clearInterval(timer)
  const pending = []
  if (tickPromise) pending.push(tickPromise)
  if (pollPromise) pending.push(pollPromise)
  if (flushPromise) pending.push(flushPromise)
  pending.push(...active.values())
  const settled = await settleWithin(pending, SHUTDOWN_GRACE_MS)
  signals.cleanup()
  releaseLock(lock)
  if (!settled) process.exit(stopCode)
}

function scheduleDue(s, entries, now, woke, active, track) {
  const due = []
  for (const entry of entries) {
    if (!entry?.job || entry.paused || entry.done || entry.next_at === null || entry.next_at === undefined) continue
    if (entry.next_at > now) continue
    try {
      if (woke && now - entry.next_at > MISSED_AFTER_MS) {
        const claimed = jobs.advance(s, entry, now)
        if (claimed) noticeMissed(s, entry.job.id, entry.next_at)
        continue
      }
      const allowOverlap = allowOverlapFor(s, entry.job, entry)
      if (!allowOverlap && activeRunFor(s, entry.job.id, null)) {
        const claimed = jobs.advance(s, entry, now)
        if (claimed) safeLog(s, 'warning', null, null, `skipped ${entry.job.id}: another run is active`)
        continue
      }
      due.push(entry)
    } catch {
      safeLog(s, 'error', null, null, `schedule check failed for ${entry.job.id}`)
    }
  }
  due.sort((a, b) => (a.next_at - b.next_at) || String(a.job.id).localeCompare(String(b.job.id)))
  for (const entry of due) {
    if (active.size >= maxSlots(s)) break
    const job = entry.job
    let inputs
    try { inputs = jobs.inputs(job, {}) } catch {
      safeLog(s, 'error', null, null, `input resolution failed for ${job.id}`)
      try { jobs.advance(s, entry, now) } catch {}
      continue
    }
    const owner = randomUUID()
    let created
    try {
      created = tx(s, () => createRunInTx(s, entry, inputs, false, now, owner))
    } catch {
      safeLog(s, 'error', null, null, `run creation failed for ${job.id}`)
      continue
    }
    if (created.busy) break
    if (created.conflict) {
      try {
        if (jobs.advance(s, entry, now)) safeLog(s, 'warning', null, null, `skipped ${job.id}: another run is active`)
      } catch {}
      continue
    }
    let advanced = false
    try { advanced = Boolean(jobs.advance(s, entry, now)) } catch {
      safeLog(s, 'error', null, null, `schedule advance failed for ${job.id}`)
    }
    if (!advanced) {
      tx(s, () => {
        const current = getRun(s, created.id)
        if (!current || current.status !== 'claiming') return
        const at = Date.now()
        s.db.prepare(
          "UPDATE engine_runs SET status = 'failed', error = 'schedule changed before start', owner = NULL, pid = NULL, slot = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'claiming'",
        ).run(at, at, created.id)
        s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(created.id)
      })
      continue
    }
    let snapshot
    try {
      snapshot = snapshotJob(s, entry, created.id)
    } catch (error) {
      const text = `snapshot failed: ${message(error)}`
      const changed = tx(s, () => {
        const current = getRun(s, created.id)
        if (!current || current.status !== 'claiming') return null
        const at = Date.now()
        s.db.prepare(
          "UPDATE engine_runs SET status = 'failed', error = ?, snapshot_dir = NULL, owner = NULL, pid = NULL, slot = NULL, finished_at = ?, updated_at = ?, heartbeat_at = NULL, lease_until = NULL WHERE id = ? AND status = 'claiming'",
        ).run(text, at, at, created.id)
        s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(created.id)
        return current
      })
      if (changed) {
        safeLog(s, 'error', created.id, null, 'snapshot failed')
        noticeFailed(s, job.id, created.id)
      }
      continue
    }
    const started = Date.now()
    let launched = false
    try {
      launched = tx(s, () => {
        const current = getRun(s, created.id)
        if (!current || current.status !== 'claiming') return false
        if (current.cancel_requested) {
          finishCancelledInTx(s, current, started)
          return false
        }
        s.db.prepare(
          "UPDATE engine_runs SET status = 'running', snapshot_dir = ?, started_at = ?, updated_at = ?, heartbeat_at = ?, lease_until = ? WHERE id = ? AND status = 'claiming'",
        ).run(snapshot, started, started, started, started + LEASE_MS, created.id)
        s.db.prepare('UPDATE engine_slots SET lease_until = ? WHERE run_id = ?').run(started + LEASE_MS, created.id)
        return true
      })
    } catch {
      safeLog(s, 'error', created.id, null, 'run launch failed')
      try {
        tx(s, () => {
          const current = getRun(s, created.id)
          if (!current || current.status !== 'claiming') return
          const at = Date.now()
          s.db.prepare(
            "UPDATE engine_runs SET status = 'failed', error = 'could not start run', owner = NULL, pid = NULL, slot = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'claiming'",
          ).run(at, at, created.id)
          s.db.prepare('DELETE FROM engine_slots WHERE run_id = ?').run(created.id)
        })
      } catch {}
      noticeFailed(s, job.id, created.id)
    }
    if (!launched) continue
    track(created.id, owner)
  }
}
