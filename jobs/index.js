import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fail, fields, parse } from '../core.js'
import { validateTrigger, next } from '../trigger/index.js'
import { validateStep } from '../steps/index.js'
import * as waits from '../waits/index.js'
import * as reports from '../reports/index.js'
import * as engine from '../engine/index.js'

const SCHEMA = 1
const JOB_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
const TEMPLATE_NAME = JOB_ID
const INPUT_NAME = /^[a-z][a-z0-9_]{0,63}$/
const FILE_EXT = /\.(?:json|ya?ml)$/
const JOB_FIELDS = [
  'schema', 'id', 'version', 'name', 'description', 'project', 'cwd', 'timeout_ms',
  'paused', 'trigger', 'steps', 'inputs', 'ends_at', 'allow_overlap',
]
const TEMPLATE_FIELDS = [...JOB_FIELDS, 'defaults', 'required_config']
const INPUT_FIELDS = ['type', 'description', 'min', 'max', 'default']
const LEGACY_APPROVAL_FIELDS = ['server', 'create_tool', 'get_tool', 'request', 'binding']
const APPROVAL_TTL_MS = 86_400_000
const REQUEST_STALE_MS = 5_000

export function init(s) {
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS jobs_state (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      dir TEXT NOT NULL,
      file TEXT NOT NULL,
      digest TEXT NOT NULL,
      version INTEGER NOT NULL,
      trigger_json TEXT NOT NULL,
      schedule_json TEXT NOT NULL,
      paused INTEGER NOT NULL,
      file_paused INTEGER NOT NULL,
      next_at INTEGER,
      done INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS jobs_pending (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      manual INTEGER NOT NULL,
      dir TEXT NOT NULL,
      file TEXT NOT NULL,
      digest TEXT NOT NULL,
      job_json TEXT NOT NULL,
      key TEXT NOT NULL,
      until INTEGER NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)
}

function hasOwn(object, key) {
  return Object.hasOwn(object, key)
}

function normalizeValue(value) {
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = normalizeValue(value[key])
    return out
  }
  return value
}

function canonical(value) {
  return JSON.stringify(normalizeValue(value))
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function assertJobId(id) {
  if (typeof id !== 'string' || !JOB_ID.test(id)) fail(78, 'job id must match ^[a-z0-9][a-z0-9_-]{0,63}$')
  return id
}

function checkInput(name, spec, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(78, `input ${name} must be a number; no run was started`)
  if (value < spec.min || value > spec.max) fail(78, `input ${name} must be from ${spec.min} to ${spec.max}; no run was started`)
  return value
}

function normalizeInputs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(78, 'job inputs must be an object')
  const inputs = {}
  for (const [name, spec] of Object.entries(raw)) {
    if (!INPUT_NAME.test(name)) fail(78, `input ${JSON.stringify(name)} must match ^[a-z][a-z0-9_]{0,63}$`)
    fields(spec, INPUT_FIELDS, `input ${name}`)
    if (spec.type !== 'number') fail(78, `input ${name} type must be "number"`)
    if (typeof spec.description !== 'string' || !spec.description.trim()) fail(78, `input ${name} needs a description`)
    if (!Number.isFinite(spec.min) || !Number.isFinite(spec.max) || spec.min > spec.max) {
      fail(78, `input ${name} needs min and max numbers`)
    }
    const item = { type: 'number', description: spec.description.trim(), min: spec.min, max: spec.max }
    if (spec.default !== undefined) item.default = checkInput(name, item, spec.default)
    inputs[name] = item
  }
  return inputs
}

export function inputs(job, given) {
  const raw = given === undefined ? {} : given
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(78, 'inputs must be an object; no run was started')
  const declared = job?.inputs || {}
  for (const name of Object.keys(raw)) {
    if (!hasOwn(declared, name)) fail(78, `unknown input ${JSON.stringify(name)}; no run was started`)
  }
  const values = {}
  for (const [name, spec] of Object.entries(declared)) {
    if (hasOwn(raw, name)) values[name] = checkInput(name, spec, raw[name])
    else if (spec.default !== undefined) values[name] = spec.default
  }
  return values
}

function wrapStepError(error, label, index) {
  if (error?.code !== 78) throw error
  const message = String(error.message ?? error)
  const named = label && message.split(/[^\w-]/).includes(label)
  fail(78, named ? message : `step ${label ?? index + 1}: ${message}`)
}

export function check(rawJob, now = Date.now(), options = {}) {
  const opts = typeof options === 'string' ? { source: options } : options || {}
  const source = opts.source === 'agent' ? 'agent' : 'config'
  const strictPast = opts.strictPast !== false
  const at = now === undefined ? Date.now() : now
  if (typeof at !== 'number' || !Number.isFinite(at)) fail(78, 'job check needs a valid time')
  fields(rawJob, JOB_FIELDS, 'job')
  if (rawJob.schema !== undefined && rawJob.schema !== SCHEMA) {
    fail(78, `unsupported job schema ${JSON.stringify(rawJob.schema)}`)
  }
  const id = assertJobId(rawJob.id)
  if (typeof rawJob.name !== 'string' || !rawJob.name.trim()) fail(78, 'job name is required')
  const version = rawJob.version === undefined ? 1 : rawJob.version
  if (!Number.isInteger(version) || version < 1) fail(78, 'job version must be a positive integer')
  if (rawJob.description !== undefined && typeof rawJob.description !== 'string') {
    fail(78, 'job description must be a string')
  }
  let project
  if (rawJob.project !== undefined) {
    if (typeof rawJob.project !== 'string' || !rawJob.project.trim()) {
      fail(78, 'job project must be a non-empty string')
    }
    project = rawJob.project.trim()
  }
  let cwd
  if (rawJob.cwd !== undefined) {
    if (typeof rawJob.cwd !== 'string' || !rawJob.cwd.trim()) fail(78, 'job cwd must be a non-empty string')
    cwd = rawJob.cwd
  }
  let timeoutMs
  if (rawJob.timeout_ms !== undefined) {
    if (typeof rawJob.timeout_ms !== 'number' || !Number.isFinite(rawJob.timeout_ms) || rawJob.timeout_ms <= 0) {
      fail(78, 'job timeout_ms must be positive')
    }
    timeoutMs = rawJob.timeout_ms
  }
  let paused
  if (rawJob.paused !== undefined) {
    if (typeof rawJob.paused !== 'boolean') fail(78, 'job paused must be true or false')
    paused = rawJob.paused
  }
  let allowOverlap
  if (rawJob.allow_overlap !== undefined) {
    if (typeof rawJob.allow_overlap !== 'boolean') fail(78, 'job allow_overlap must be true or false')
    allowOverlap = rawJob.allow_overlap
  }
  let endsAt
  if (rawJob.ends_at !== undefined) {
    if (typeof rawJob.ends_at !== 'string' || !rawJob.ends_at.trim()) {
      fail(78, 'job ends_at must be an ISO timestamp with offset')
    }
    endsAt = rawJob.ends_at
  }
  if (rawJob.trigger === undefined) fail(78, 'job trigger is required')
  validateTrigger(rawJob.trigger)
  const trigger = rawJob.trigger && typeof rawJob.trigger === 'object' && !Array.isArray(rawJob.trigger)
    ? { ...rawJob.trigger }
    : rawJob.trigger
  if (strictPast) next(trigger, null, at, endsAt)
  else next(trigger, at, at, endsAt)
  const normalizedInputs = rawJob.inputs === undefined ? undefined : normalizeInputs(rawJob.inputs)
  if (!Array.isArray(rawJob.steps) || !rawJob.steps.length) fail(78, 'job needs a non-empty steps array')
  const seen = new Set()
  const steps = rawJob.steps.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(78, `step ${index + 1} must be an object`)
    const label = typeof raw.id === 'string' && raw.id ? raw.id : null
    try {
      validateStep(raw)
    } catch (error) {
      wrapStepError(error, label, index)
    }
    const stepId = raw.id
    if (seen.has(stepId)) fail(78, `step ${stepId}: duplicate step id ${JSON.stringify(stepId)}`)
    seen.add(stepId)
    if (source === 'agent' && raw.type === 'approval') {
      for (const field of LEGACY_APPROVAL_FIELDS) {
        if (raw[field] !== undefined) fail(78, `step ${stepId}: legacy approval is allowed only in config jobs`)
      }
    }
    return raw
  })
  const job = { schema: SCHEMA, id, version, name: rawJob.name.trim(), trigger, steps }
  if (normalizedInputs !== undefined) job.inputs = normalizedInputs
  if (rawJob.description !== undefined) job.description = rawJob.description
  if (project !== undefined) job.project = project
  if (cwd !== undefined) job.cwd = cwd
  if (timeoutMs !== undefined) job.timeout_ms = timeoutMs
  if (paused !== undefined) job.paused = paused
  if (endsAt !== undefined) job.ends_at = endsAt
  if (allowOverlap !== undefined) job.allow_overlap = allowOverlap
  return job
}

function jobNeedsApproval(job) {
  return job.steps.some(step => step.type === 'shell'
    || (step.type === 'prompt' && typeof step.command === 'string' && step.command.trim()))
}

function scheduleMeta(job) {
  return {
    trigger_json: canonical(job.trigger),
    schedule_json: canonical({ trigger: job.trigger, ends_at: job.ends_at ?? null }),
  }
}

function tx(s, fn) {
  return s.db.transaction(fn).immediate()
}

function stateRow(s, id) {
  return s.db.prepare('SELECT * FROM jobs_state WHERE id = ?').get(id) ?? null
}

function deleteState(s, id) {
  s.db.prepare('DELETE FROM jobs_state WHERE id = ?').run(id)
}

function upsertState(s, row) {
  s.db.prepare(`
    INSERT INTO jobs_state(id, source, dir, file, digest, version, trigger_json, schedule_json,
      paused, file_paused, next_at, done, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source = excluded.source, dir = excluded.dir, file = excluded.file, digest = excluded.digest,
      version = excluded.version, trigger_json = excluded.trigger_json, schedule_json = excluded.schedule_json,
      paused = excluded.paused, file_paused = excluded.file_paused, next_at = excluded.next_at,
      done = excluded.done, updated_at = excluded.updated_at
  `).run(
    row.id, row.source, row.dir, row.file, row.digest, row.version, row.trigger_json, row.schedule_json,
    row.paused, row.file_paused, row.next_at, row.done, row.updated_at,
  )
}

function pendingRow(s, id) {
  return s.db.prepare('SELECT * FROM jobs_pending WHERE id = ?').get(id) ?? null
}

function allPending(s) {
  return s.db.prepare('SELECT * FROM jobs_pending ORDER BY id').all()
}

function putPending(s, row) {
  s.db.prepare(`
    INSERT INTO jobs_pending(id, action, manual, dir, file, digest, job_json, key, until, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      action = excluded.action, manual = excluded.manual, dir = excluded.dir, file = excluded.file,
      digest = excluded.digest, job_json = excluded.job_json, key = excluded.key, until = excluded.until,
      state = excluded.state, created_at = excluded.created_at, updated_at = excluded.updated_at
  `).run(
    row.id, row.action, row.manual, row.dir, row.file, row.digest, row.job_json,
    row.key, row.until, row.state, row.created_at, row.updated_at,
  )
}

function deletePending(s, id) {
  s.db.prepare('DELETE FROM jobs_pending WHERE id = ?').run(id)
}

function cancelCreationWait(s, id) {
  try { waits.cancel(s, `create:${id}`) } catch {}
}

function cancelSideEffects(s, id, source) {
  try { engine.cancelRuns(s, id, source) } catch {}
  try { waits.cancel(s, id) } catch {}
}

function dropAgentState(s, states, id) {
  const state = states.get(id)
  if (!state || state.source !== 'agent') return
  deleteState(s, id)
  states.delete(id)
  cancelSideEffects(s, id, 'agent')
  try { reports.clear(s, `failed:${id}`) } catch {}
  try { reports.clear(s, `missed:${id}`) } catch {}
}

function normalizeUntil(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return fallback
}

function approvalSummary(action, job) {
  const kinds = job.steps.map(step => step.type).join(', ')
  return `${action} job ${job.id}: ${job.name} (${kinds})`.slice(0, 400)
}

function readJobText(file, label) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    fail(78, `${label}: cannot read job file`)
  }
}

function scanDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => !entry.name.startsWith('.') && FILE_EXT.test(entry.name))
      .filter(entry => {
        try {
          return entry.isFile() || (entry.isSymbolicLink() && statSync(join(dir, entry.name)).isFile())
        } catch {
          return false
        }
      })
      .map(entry => entry.name)
      .sort()
  } catch {
    return null
  }
}

function loadJobFile(dir, name, source, dirIndex, now) {
  const file = join(dir, name)
  const raw = parse(readJobText(file, name), name)
  const job = check(raw, now, { source, strictPast: false })
  return { id: job.id, job, source, dir, dirIndex, file, rel: name, digest: sha256(canonical(job)) }
}

function scanConfig(s, now, errors) {
  const list = []
  const unreadable = []
  for (const [dirIndex, dir] of s.config.source_dirs.entries()) {
    const names = scanDir(dir)
    if (!names) {
      unreadable.push({ dirIndex, dir })
      continue
    }
    for (const name of names) {
      try {
        list.push(loadJobFile(dir, name, 'config', dirIndex, now))
      } catch {
        errors.push({ source: 'config', dirIndex, rel: name, id: null, kind: 'invalid' })
      }
    }
  }
  return { list, unreadable }
}

function scanAgent(s, now, errors) {
  const list = []
  const dir = s.config.agent_jobs_dir
  const names = scanDir(dir)
  if (!names) return { list, unreadable: true }
  for (const name of names) {
    try {
      list.push(loadJobFile(dir, name, 'agent', 0, now))
    } catch {
      errors.push({ source: 'agent', dirIndex: 0, rel: name, id: null, kind: 'invalid' })
    }
  }
  return { list, unreadable: false }
}

function groupCandidates(list, errors) {
  const groups = new Map()
  for (const cand of list) {
    const arr = groups.get(cand.id) ?? []
    arr.push(cand)
    groups.set(cand.id, arr)
  }
  const map = new Map()
  for (const [id, arr] of groups) {
    if (arr.length === 1) {
      map.set(id, arr[0])
    } else {
      for (const cand of arr) {
        errors.push({ source: cand.source, dirIndex: cand.dirIndex, rel: cand.rel, id, kind: 'collision' })
      }
    }
  }
  return map
}

function fileNotice(err) {
  const where = err.source === 'config' ? 'config' : 'agent'
  const id = `job:file:${where}:${err.dirIndex}:${err.rel}`
  if (err.kind === 'collision') {
    return {
      id,
      text: `${where} job file ${err.rel} has the same job id ${err.id} as another file`,
      do: 'rename or remove one of the job files',
    }
  }
  return {
    id,
    text: `${where} job file ${err.rel} is invalid`,
    do: `run: omp-automation check ${err.rel}`,
  }
}

function entryFor(s, cand, state) {
  return {
    job: cand.job,
    source: cand.source,
    dir: cand.dir,
    paused: Boolean(state.paused),
    next_at: state.next_at ?? null,
    done: Boolean(state.done),
    allow_overlap: cand.job.allow_overlap ?? (s.config.allow_overlap === true),
  }
}

function publicEntry(entry) {
  return {
    id: entry.job.id,
    job: entry.job,
    source: entry.source,
    paused: entry.paused,
    next_at: entry.next_at,
    done: entry.done,
  }
}

function waitState(s, key) {
  if (typeof key !== 'string' || !key) return 'expired'
  try {
    return waits.status(s, key)?.state ?? 'expired'
  } catch {
    return 'expired'
  }
}

function claimPendingRow(s, row) {
  let claimed = false
  let oldKey = ''
  let oldAction = ''
  tx(s, () => {
    const existing = pendingRow(s, row.id)
    if (existing) {
      if (existing.state === 'requesting' && row.updated_at - existing.created_at < REQUEST_STALE_MS) return
      if (existing.state === 'waiting' && existing.digest === row.digest) return
      oldKey = existing.key || ''
      oldAction = existing.action || ''
      s.db.prepare('DELETE FROM jobs_pending WHERE id = ?').run(row.id)
    }
    putPending(s, row)
    claimed = true
  })
  return { claimed, oldKey, oldAction }
}

function requestApproval(s, params) {
  const now = Date.now()
  const row = {
    id: params.id,
    action: params.action,
    manual: params.manual ? 1 : 0,
    dir: params.dir,
    file: params.file,
    digest: params.digest,
    job_json: JSON.stringify(params.job),
    key: '',
    until: 0,
    state: 'requesting',
    created_at: now,
    updated_at: now,
  }
  const claimed = claimPendingRow(s, row)
  if (!claimed.claimed) return null
  if (claimed.oldKey || claimed.oldAction) cancelCreationWait(s, params.id)
  const until = Date.now() + APPROVAL_TTL_MS
  try {
    const result = waits.approval(s, `create:${params.id}`, params.digest, approvalSummary(params.action, params.job), until)
    const key = typeof result?.key === 'string' ? result.key : ''
    if (!key) fail(78, 'approval did not return a wait key')
    const finalUntil = normalizeUntil(result?.until, until)
    putPending(s, { ...row, key, until: finalUntil, state: 'waiting', updated_at: Date.now() })
    return { key, until: finalUntil }
  } catch (error) {
    if (error?.code === 78 && params.storeUnavailable) {
      putPending(s, { ...row, key: '', until: 0, state: 'unavailable', updated_at: Date.now() })
      return null
    }
    deletePending(s, params.id)
    throw error
  }
}

function activateState(s, cand, existing, now) {
  const job = cand.job
  const filePaused = job.paused ? 1 : 0
  const { trigger_json, schedule_json } = scheduleMeta(job)
  let paused, next_at, done, trig, sched
  if (!existing) {
    paused = filePaused
    trig = trigger_json
    sched = schedule_json
    done = 0
    if (paused) {
      next_at = null
    } else {
      const planned = next(job.trigger, null, now, job.ends_at)
      next_at = planned
      if (planned === null) done = 1
    }
  } else {
    trig = existing.trigger_json
    sched = existing.schedule_json
    let effPaused = existing.paused ? 1 : 0
    const oldFilePaused = existing.file_paused ? 1 : 0
    if (filePaused !== oldFilePaused) effPaused = filePaused
    next_at = existing.next_at ?? null
    done = existing.done ? 1 : 0
    if (schedule_json !== sched) {
      if (trigger_json !== trig) {
        trig = trigger_json
        sched = schedule_json
        done = 0
        if (effPaused) {
          next_at = null
        } else {
          const planned = next(job.trigger, null, now, job.ends_at)
          next_at = planned
          if (planned === null) done = 1
        }
      } else {
        sched = schedule_json
        if (!done && !effPaused) {
          if (next_at !== null && job.ends_at !== undefined) {
            const endMs = Date.parse(job.ends_at)
            if (Number.isFinite(endMs) && next_at > endMs) {
              next_at = null
              done = 1
            }
          } else if (next_at === null) {
            const planned = next(job.trigger, null, now, job.ends_at)
            next_at = planned
            if (planned === null) done = 1
          }
        }
      }
    }
    if (effPaused !== (existing.paused ? 1 : 0)) {
      if (effPaused) {
        next_at = null
      } else if (!done && next_at === null) {
        const planned = next(job.trigger, null, now, job.ends_at)
        next_at = planned
        if (planned === null) done = 1
      }
    }
    paused = effPaused
  }
  if (paused) next_at = null
  const row = {
    id: cand.id,
    source: cand.source,
    dir: cand.dir,
    file: cand.file,
    digest: cand.digest,
    version: job.version,
    trigger_json: trig,
    schedule_json: sched,
    paused,
    file_paused: filePaused,
    next_at,
    done,
    updated_at: now,
  }
  upsertState(s, row)
  return row
}

function insideAgentDir(s, file) {
  return dirname(resolve(file)) === resolve(s.config.agent_jobs_dir)
}

function safeUnlink(file) {
  try {
    unlinkSync(file)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

function writeJobFile(file, job) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(temp, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw error
  }
}

function agentFileConflict(s, id) {
  const dir = s.config.agent_jobs_dir
  for (const ext of ['.json', '.yml', '.yaml']) {
    if (existsSync(join(dir, `${id}${ext}`))) return true
  }
  return false
}

function configJobFor(s, id, now = Date.now()) {
  if (stateRow(s, id)?.source === 'config') return true
  for (const dir of s.config.source_dirs) {
    const names = scanDir(dir)
    if (!names) continue
    for (const name of names) {
      try {
        if (loadJobFile(dir, name, 'config', 0, now).id === id) return true
      } catch {}
    }
  }
  return false
}

function beginPendingMutation(s, params) {
  const result = requestApproval(s, {
    id: params.id,
    action: params.action,
    manual: 0,
    dir: params.dir,
    file: params.file,
    digest: params.digest,
    job: params.job,
    storeUnavailable: false,
  })
  if (!result) fail(2, `job ${params.id} already waits for approval`)
  return result
}

export function sync(s) {
  const now = Date.now()
  const errors = []
  const configScan = scanConfig(s, now, errors)
  const agentScan = scanAgent(s, now, errors)
  const configMap = groupCandidates(configScan.list, errors)
  const agentMap = groupCandidates(agentScan.list, errors)
  const states = new Map(s.db.prepare('SELECT * FROM jobs_state').all().map(row => [row.id, row]))
  const pendings = new Map(allPending(s).map(row => [row.id, row]))
  const unreadableConfigDirs = new Set(configScan.unreadable.map(item => item.dir))
  const preservedConfigIds = new Set()
  for (const state of states.values()) {
    if (state.source === 'config' && unreadableConfigDirs.has(state.dir)) preservedConfigIds.add(state.id)
  }
  const ownedConfigIds = new Set([...configMap.keys(), ...preservedConfigIds])
  const approvedAgent = new Map()
  const blockedAgent = new Set()
  const shadowed = new Set()
  const entries = []
  const seen = new Set()

  for (const p of agentScan.unreadable ? [] : [...pendings.values()]) {
    if (!pendings.has(p.id)) continue
    const cand = agentMap.get(p.id) ?? null
    if (p.manual) {
      if (!cand || cand.digest !== p.digest) {
        cancelCreationWait(s, p.id)
        deletePending(s, p.id)
        pendings.delete(p.id)
        continue
      }
      if (p.state === 'requesting') {
        if (now - p.created_at >= REQUEST_STALE_MS) {
          deletePending(s, p.id)
          pendings.delete(p.id)
          continue
        }
        blockedAgent.add(p.id)
        continue
      }
      if (p.state === 'unavailable') {
        deletePending(s, p.id)
        pendings.delete(p.id)
        continue
      }
      if (p.state === 'approved') {
        approvedAgent.set(p.id, p.digest)
        deletePending(s, p.id)
        pendings.delete(p.id)
        continue
      }
      if (p.state === 'waiting') {
        const status = waitState(s, p.key)
        if (status === 'approved') {
          approvedAgent.set(p.id, p.digest)
          deletePending(s, p.id)
          pendings.delete(p.id)
          continue
        }
        if (status === 'waiting') {
          blockedAgent.add(p.id)
          continue
        }
        const terminal = status === 'denied' ? 'denied' : 'expired'
        const updated = { ...p, state: terminal, updated_at: now }
        putPending(s, updated)
        pendings.set(p.id, updated)
        blockedAgent.add(p.id)
        continue
      }
      blockedAgent.add(p.id)
    } else {
      if (p.action === 'change' && !agentMap.has(p.id) && !states.has(p.id) && !existsSync(p.file)) {
        cancelCreationWait(s, p.id)
        deletePending(s, p.id)
        pendings.delete(p.id)
        continue
      }
      if (p.state === 'requesting') {
        if (now - p.created_at >= REQUEST_STALE_MS) {
          deletePending(s, p.id)
          pendings.delete(p.id)
        }
        continue
      }
      if (p.state === 'unavailable') {
        deletePending(s, p.id)
        pendings.delete(p.id)
        continue
      }
      if (p.state === 'waiting') {
        const status = waitState(s, p.key)
        if (status === 'waiting') continue
        if (status === 'approved') p.state = 'approved'
        else {
          deletePending(s, p.id)
          pendings.delete(p.id)
        }
        continue
      }
      deletePending(s, p.id)
      pendings.delete(p.id)
    }
  }

  for (const p of agentScan.unreadable ? [] : [...pendings.values()]) {
    if (p.manual || p.state !== 'approved') continue
    if (configMap.has(p.id)) {
      deletePending(s, p.id)
      pendings.delete(p.id)
      continue
    }
    const job = JSON.parse(p.job_json)
    if (p.action === 'change') {
      const state = states.get(p.id)
      if (!state && !existsSync(p.file)) {
        deletePending(s, p.id)
        pendings.delete(p.id)
        continue
      }
      try {
        writeJobFile(p.file, job)
      } catch {
        continue
      }
    } else {
      const existing = agentMap.get(p.id)
      if (existing) {
        if (existing.digest === p.digest) {
          approvedAgent.set(p.id, p.digest)
          deletePending(s, p.id)
          pendings.delete(p.id)
          continue
        }
        deletePending(s, p.id)
        pendings.delete(p.id)
        continue
      }
      if (existsSync(p.file)) {
        deletePending(s, p.id)
        pendings.delete(p.id)
        continue
      }
      try {
        writeJobFile(p.file, job)
      } catch {
        continue
      }
    }
    const cand = {
      id: p.id,
      job,
      source: 'agent',
      dir: p.dir,
      dirIndex: 0,
      file: p.file,
      rel: basename(p.file),
      digest: p.digest,
    }
    agentMap.set(p.id, cand)
    approvedAgent.set(p.id, p.digest)
    deletePending(s, p.id)
    pendings.delete(p.id)
  }

  for (const id of ownedConfigIds) {
    const agentCand = agentMap.get(id)
    if (agentCand) {
      agentMap.delete(id)
      shadowed.add(id)
      dropAgentState(s, states, id)
      const pending = pendings.get(id)
      if (pending) {
        cancelCreationWait(s, id)
        deletePending(s, id)
        pendings.delete(id)
      }
      blockedAgent.delete(id)
      approvedAgent.delete(id)
      continue
    }
    const pending = pendings.get(id) ?? pendingRow(s, id)
    if (pending) {
      cancelCreationWait(s, id)
      deletePending(s, id)
      pendings.delete(id)
    }
    dropAgentState(s, states, id)
  }

  for (const cand of configMap.values()) {
    if (preservedConfigIds.has(cand.id)) continue
    let existing = states.get(cand.id) ?? null
    if (existing && existing.source !== 'config') {
      cancelSideEffects(s, cand.id)
      deleteState(s, cand.id)
      states.delete(cand.id)
      existing = null
    }
    try {
      const state = activateState(s, cand, existing, now)
      states.set(cand.id, state)
      seen.add(cand.id)
      entries.push(entryFor(s, cand, state))
    } catch {
      errors.push({ source: cand.source, dirIndex: cand.dirIndex, rel: cand.rel, id: null, kind: 'invalid' })
    }
  }

  for (const cand of agentMap.values()) {
    const id = cand.id
    if (blockedAgent.has(id) || shadowed.has(id)) continue
    const pending = pendings.get(id)
    if (pending && pending.manual === 0) {
      if (pending.action !== 'change') {
        blockedAgent.add(id)
        continue
      }
      if (pending.digest === cand.digest && approvedAgent.get(id) !== cand.digest) {
        blockedAgent.add(id)
        continue
      }
    }
    let existing = states.get(id) ?? null
    if (existing && existing.source !== 'agent') {
      cancelSideEffects(s, id)
      deleteState(s, id)
      states.delete(id)
      existing = null
    }
    const approved = approvedAgent.get(id) === cand.digest
      || Boolean(existing && existing.digest === cand.digest)
    if (jobNeedsApproval(cand.job) && !approved) {
      const action = existing ? 'change' : 'create'
      try {
        requestApproval(s, {
          id,
          action,
          manual: 1,
          dir: cand.dir,
          file: cand.file,
          digest: cand.digest,
          job: cand.job,
          storeUnavailable: true,
        })
      } catch {
        errors.push({ source: cand.source, dirIndex: cand.dirIndex, rel: cand.rel, id: null, kind: 'invalid' })
      }
      blockedAgent.add(id)
      continue
    }
    try {
      const state = activateState(s, cand, existing, now)
      states.set(id, state)
      seen.add(id)
      entries.push(entryFor(s, cand, state))
    } catch {
      errors.push({ source: cand.source, dirIndex: cand.dirIndex, rel: cand.rel, id: null, kind: 'invalid' })
    }
  }

  for (const [id, state] of [...states.entries()]) {
    if (seen.has(id)) continue
    if (state.source === 'config' && unreadableConfigDirs.has(state.dir)) continue
    if (agentScan.unreadable && state.source === 'agent') continue
    deleteState(s, id)
    states.delete(id)
    cancelSideEffects(s, id)
  }

  const notices = new Map()
  for (const err of errors) {
    const notice = fileNotice(err)
    notices.set(notice.id, notice)
  }
  for (const id of shadowed) {
    const notice = {
      id: `job:shadow:${id}`,
      text: `agent job ${id} is ignored because a config job has the same name`,
      do: 'remove or rename the agent job file',
    }
    notices.set(notice.id, notice)
  }
  for (const p of allPending(s)) {
    if (p.manual && p.state === 'unavailable') {
      notices.set(`job:approval:${p.id}`, {
        id: `job:approval:${p.id}`,
        text: `agent job ${p.id} needs approval but phone approval is not configured`,
        do: 'set approval_server and approval_tool in the settings file',
      })
    } else if (p.manual && p.state === 'denied') {
      notices.set(`job:approval:${p.id}`, {
        id: `job:approval:${p.id}`,
        text: `agent job ${p.id} was not approved`,
        do: 'change or remove the agent job file',
      })
    } else if (p.manual && p.state === 'expired') {
      notices.set(`job:approval:${p.id}`, {
        id: `job:approval:${p.id}`,
        text: `agent job ${p.id} approval expired`,
        do: 'change or remove the agent job file',
      })
    }
  }
  for (const item of configScan.unreadable) {
    notices.set(`job:folder:config:${item.dirIndex}`, {
      id: `job:folder:config:${item.dirIndex}`,
      text: `config job folder ${item.dirIndex + 1} cannot be read`,
      do: 'check the source_dirs folder and its permissions',
    })
  }
  if (agentScan.unreadable) {
    notices.set('job:folder:agent', {
      id: 'job:folder:agent',
      text: 'agent job folder cannot be read',
      do: 'check the agent_jobs_dir folder and its permissions',
    })
  }
  reports.syncNotices(s, 'job:', [...notices.values()])
  entries.sort((a, b) => a.job.id.localeCompare(b.job.id))
  return entries
}

export function advance(s, entry, now) {
  const id = entry?.job?.id
  if (typeof id !== 'string') return false
  const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const { trigger_json, schedule_json } = scheduleMeta(entry.job)
  return Boolean(tx(s, () => {
    const state = stateRow(s, id)
    if (!state) return false
    if (state.source !== entry.source || state.dir !== entry.dir) return false
    if (state.paused || state.done) return false
    if (state.next_at === null || state.next_at > at) return false
    if (state.next_at !== entry.next_at) return false
    if (state.trigger_json !== trigger_json || state.schedule_json !== schedule_json) return false
    const planned = next(entry.job.trigger, state.next_at, at, entry.job.ends_at)
    const nextAt = planned === null ? null : planned
    const done = planned === null ? 1 : 0
    const changes = s.db.prepare(
      'UPDATE jobs_state SET next_at = ?, done = ?, updated_at = ? WHERE id = ? AND next_at = ? AND paused = 0 AND done = 0',
    ).run(nextAt, done, Date.now(), id, state.next_at).changes
    return Number(changes) === 1
  }))
}

export function list(s) {
  return sync(s).map(entry => {
    const view = {
      id: entry.job.id,
      name: entry.job.name,
      version: entry.job.version,
      digest: sha256(canonical(entry.job)),
      source: entry.source,
      status: entry.done ? 'done' : entry.paused ? 'paused' : 'active',
      paused: entry.paused,
      next_at: entry.next_at,
      done: entry.done,
      trigger: entry.job.trigger,
      steps: entry.job.steps.map(step => `${step.id}:${step.type}`),
    }
    if (entry.job.description !== undefined) view.description = entry.job.description
    return view
  })
}

function createJob(s, id, rawJob, now) {
  if (!rawJob || typeof rawJob !== 'object' || Array.isArray(rawJob)) fail(78, 'job must be an object')
  const jobId = id === undefined || id === null ? rawJob.id : id
  if (rawJob.id !== undefined && rawJob.id !== jobId) fail(78, 'job id must match create id')
  const candidate = rawJob.id === undefined ? { ...rawJob, id: jobId } : rawJob
  const job = check(candidate, now, { source: 'agent' })
  sync(s)
  const state = stateRow(s, job.id)
  if (configJobFor(s, job.id, now) || state?.source === 'config') fail(2, `job ${job.id} is defined in config and read-only`)
  if (state) fail(2, `job ${job.id} already exists; change it instead`)
  if (pendingRow(s, job.id)) fail(2, `job ${job.id} already exists or waits for approval`)
  if (agentFileConflict(s, job.id)) fail(2, `job ${job.id} already exists; change it instead`)
  const file = join(s.config.agent_jobs_dir, `${job.id}.json`)
  const digest = sha256(canonical(job))
  if (jobNeedsApproval(job)) {
    const result = beginPendingMutation(s, {
      id: job.id, action: 'create', dir: s.config.agent_jobs_dir, file, digest, job,
    })
    return { id: job.id, action: 'create', status: 'waiting', key: result.key, until: result.until }
  }
  writeJobFile(file, job)
  const entry = sync(s).find(item => item.job.id === job.id && item.source === 'agent')
  if (!entry) fail(78, `job ${job.id} could not be started`)
  return { ...publicEntry(entry), created: true }
}

function changeJob(s, id, rawJob, now) {
  if (id === undefined || id === null) fail(78, 'change needs a job id')
  const jobId = assertJobId(id)
  if (!rawJob || typeof rawJob !== 'object' || Array.isArray(rawJob)) fail(78, 'job must be an object')
  if (rawJob.id !== undefined && rawJob.id !== jobId) fail(78, 'job id must match change id')
  const candidate = rawJob.id === undefined ? { ...rawJob, id: jobId } : rawJob
  const job = check(candidate, now, { source: 'agent' })
  sync(s)
  const state = stateRow(s, jobId)
  if (configJobFor(s, jobId, now) || state?.source === 'config') fail(2, `job ${jobId} is defined in config and read-only`)
  if (!state) fail(78, `no agent job with id ${JSON.stringify(jobId)}`)
  const previousVersion = state.version
  job.version = Math.max(Number(state.version || 0) + 1, job.version)
  if (rawJob.paused === undefined) job.paused = Boolean(state.paused)
  const digest = sha256(canonical(job))
  const file = state.file
  if (jobNeedsApproval(job)) {
    const result = beginPendingMutation(s, {
      id: jobId, action: 'change', dir: s.config.agent_jobs_dir, file, digest, job,
    })
    return {
      id: jobId, action: 'change', status: 'waiting', key: result.key, until: result.until,
      previous_version: previousVersion,
    }
  }
  writeJobFile(file, job)
  const entry = sync(s).find(item => item.job.id === jobId && item.source === 'agent')
  if (!entry) fail(78, `job ${jobId} could not be changed`)
  return { ...publicEntry(entry), changed: true, previous_version: previousVersion }
}

function pauseJob(s, id, now) {
  const jobId = assertJobId(id)
  const before = sync(s).find(item => item.job.id === jobId) ?? null
  const state = stateRow(s, jobId)
  if (!state) fail(78, `no job with id ${JSON.stringify(jobId)}`)
  if (!before) fail(78, `job ${jobId} could not be paused`)
  s.db.prepare('UPDATE jobs_state SET paused = 1, next_at = NULL, updated_at = ? WHERE id = ?').run(now, jobId)
  const entry = sync(s).find(item => item.job.id === jobId)
  if (!entry) fail(78, `job ${jobId} could not be paused`)
  return publicEntry(entry)
}

function resumeJob(s, id, now) {
  const jobId = assertJobId(id)
  const before = sync(s).find(item => item.job.id === jobId) ?? null
  const state = stateRow(s, jobId)
  if (!state) fail(78, `no job with id ${JSON.stringify(jobId)}`)
  if (!before) fail(78, `job ${jobId} could not be resumed`)
  let nextAt = state.next_at ?? null
  let done = state.done ? 1 : 0
  if (!done && nextAt === null) {
    nextAt = next(before.job.trigger, null, now, before.job.ends_at)
    if (nextAt === null) done = 1
  }
  s.db.prepare('UPDATE jobs_state SET paused = 0, next_at = ?, done = ?, updated_at = ? WHERE id = ?')
    .run(nextAt, done, now, jobId)
  const entry = sync(s).find(item => item.job.id === jobId)
  if (!entry) fail(78, `job ${jobId} could not be resumed`)
  return publicEntry(entry)
}

function deleteJob(s, id) {
  const jobId = assertJobId(id)
  sync(s)
  const state = stateRow(s, jobId)
  if (configJobFor(s, jobId) || state?.source === 'config') fail(2, `job ${jobId} is defined in config and read-only`)
  const pending = pendingRow(s, jobId)
  if (!state && !pending) fail(78, `no job with id ${JSON.stringify(jobId)}`)
  if (state) {
    if (insideAgentDir(s, state.file)) safeUnlink(state.file)
    deleteState(s, jobId)
  }
  if (pending) {
    if (pending.manual && insideAgentDir(s, pending.file)) safeUnlink(pending.file)
    deletePending(s, jobId)
  }
  cancelCreationWait(s, jobId)
  cancelSideEffects(s, jobId)
  sync(s)
  return { id: jobId, deleted: true }
}

export function mutate(s, action, id, rawJob) {
  const now = Date.now()
  switch (action) {
    case 'create': return createJob(s, id, rawJob, now)
    case 'change': return changeJob(s, id, rawJob, now)
    case 'delete': return deleteJob(s, id)
    case 'pause': return pauseJob(s, id, now)
    case 'resume': return resumeJob(s, id, now)
    default: fail(64, `unknown job action ${String(action ?? '')}`)
  }
}

function validateTemplateShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(78, 'template must be an object')
  fields(raw, TEMPLATE_FIELDS, 'template')
  if (raw.defaults !== undefined && (!raw.defaults || typeof raw.defaults !== 'object' || Array.isArray(raw.defaults))) {
    fail(78, 'template defaults must be an object')
  }
  if (raw.required_config !== undefined
    && (!Array.isArray(raw.required_config) || raw.required_config.some(key => typeof key !== 'string' || !key.trim()))) {
    fail(78, 'template required_config must be a list of names')
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    fail(78, 'template description must be a string')
  }
  if (typeof raw.id !== 'string' || !raw.id.trim()) fail(78, 'template needs id')
  if (typeof raw.name !== 'string' || !raw.name.trim()) fail(78, 'template needs name')
  if (raw.trigger === undefined) fail(78, 'template needs trigger')
  if (!Array.isArray(raw.steps) || !raw.steps.length) fail(78, 'template needs a non-empty steps list')
  return raw
}

function templateFiles(s) {
  const list = []
  for (const [dirIndex, source] of s.config.source_dirs.entries()) {
    const dir = join(source, 'templates')
    const names = scanDir(dir)
    if (!names) continue
    for (const name of names) {
      list.push({ dirIndex, dir, file: join(dir, name), base: name, name: name.replace(FILE_EXT, '') })
    }
  }
  return list
}

function templateMetadata(name, raw) {
  return {
    name,
    id: raw.id,
    title: raw.name,
    description: raw.description || '',
    defaults: raw.defaults || {},
    required_config: raw.required_config || [],
    trigger: raw.trigger,
  }
}

export function templates(s) {
  const seen = new Set()
  const list = []
  for (const item of templateFiles(s)) {
    if (!TEMPLATE_NAME.test(item.name) || seen.has(item.name)) continue
    seen.add(item.name)
    try {
      const raw = validateTemplateShape(parse(readJobText(item.file, item.base), item.base))
      list.push(templateMetadata(item.name, raw))
    } catch (error) {
      list.push({ name: item.name, error: String(error?.message ?? error) })
    }
  }
  return list
}

function findTemplate(s, name) {
  for (const item of templateFiles(s)) {
    if (item.name === name) return item
  }
  return null
}

function getPath(object, rawPath) {
  if (!rawPath) return undefined
  const bits = String(rawPath).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
  let value = object
  for (const bit of bits) {
    if (value === null || value === undefined || typeof value !== 'object' || !hasOwn(value, bit)) return undefined
    value = value[bit]
  }
  return value
}

function renderConfig(value, config) {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{\s*config\.([^{}]+?)\s*\}\}$/)
    if (whole) {
      const key = whole[1].trim()
      const resolved = getPath(config, key)
      if (resolved === undefined || resolved === null) fail(78, `template has unresolved config.${key}`)
      return resolved
    }
    return value.replace(/\{\{\s*config\.([^{}]+?)\s*\}\}/g, (_match, rawKey) => {
      const key = rawKey.trim()
      const resolved = getPath(config, key)
      if (resolved === undefined || resolved === null) fail(78, `template has unresolved config.${key}`)
      return typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved)
    })
  }
  if (Array.isArray(value)) return value.map(item => renderConfig(item, config))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, child] of Object.entries(value)) out[key] = renderConfig(child, config)
    return out
  }
  return value
}

export function install(s, name, values, start) {
  if (typeof name !== 'string' || !TEMPLATE_NAME.test(name)) fail(78, 'invalid template name')
  const item = findTemplate(s, name)
  if (!item) fail(78, `no job template named ${JSON.stringify(name)}`)
  const raw = validateTemplateShape(parse(readJobText(item.file, item.base), item.base))
  const given = values === undefined ? {} : values
  if (!given || typeof given !== 'object' || Array.isArray(given)) fail(78, 'template values must be an object')
  const merged = { ...(raw.defaults || {}) }
  for (const [key, value] of Object.entries(given)) merged[key] = value
  for (const key of raw.required_config || []) {
    if (merged[key] === undefined || merged[key] === null || merged[key] === '') {
      fail(78, `template requires config.${key}`)
    }
  }
  const definition = { ...raw }
  delete definition.defaults
  delete definition.required_config
  delete definition.description
  const rendered = renderConfig(definition, merged)
  const leftover = rendered && typeof rendered === 'object' ? JSON.stringify(rendered).match(/\{\{\s*config\.([^}\s]+)\s*\}\}/) : null
  if (leftover) fail(78, `template has unresolved config.${leftover[1]}`)
  rendered.paused = !Boolean(start)
  const now = Date.now()
  const job = check(rendered, now, { source: 'agent' })
  sync(s)
  const current = stateRow(s, job.id)
  if (configJobFor(s, job.id) || current?.source === 'config') fail(2, `job ${job.id} is defined in config and read-only`)
  if (current) fail(2, `job ${job.id} already exists; change it instead`)
  if (pendingRow(s, job.id)) fail(2, `job ${job.id} already exists or waits for approval`)
  if (agentFileConflict(s, job.id)) fail(2, `job ${job.id} already exists; change it instead`)
  const file = join(s.config.agent_jobs_dir, `${job.id}.json`)
  const digest = sha256(canonical(job))
  if (jobNeedsApproval(job)) {
    const result = beginPendingMutation(s, {
      id: job.id, action: 'install', dir: s.config.agent_jobs_dir, file, digest, job,
    })
    return { id: job.id, action: 'install', status: 'waiting', key: result.key, until: result.until, start: Boolean(start) }
  }
  writeJobFile(file, job)
  const entry = sync(s).find(item => item.job.id === job.id && item.source === 'agent')
  if (!entry) fail(78, `job ${job.id} could not be installed`)
  return { ...publicEntry(entry), start: Boolean(start) }
}
