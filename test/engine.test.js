import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { configure, open } from '../core.js'
import * as engine from '../engine/index.js'
import * as jobs from '../jobs/index.js'
import * as waits from '../waits/index.js'
import * as reports from '../reports/index.js'
import spec from '../spec/engine.json'

const root = mkdtempSync(join(tmpdir(), 'engine-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const cli = resolve(import.meta.dir, '../cli.js')
const deadPid = 2147483646

function setup(name, overrides = {}) {
  const dir = join(root, name)
  const jobsDir = join(dir, 'jobs')
  const dataDir = join(dir, 'data')
  mkdirSync(jobsDir, { recursive: true })
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({
    data_dir: dataDir,
    source_dirs: [jobsDir],
    agent_jobs_dir: join(dataDir, 'agent-jobs'),
    ...overrides,
  }))
  const config = configure(configPath)
  const s = open(config)
  const addJob = job => writeFileSync(join(jobsDir, `${job.id}.json`), JSON.stringify(job, null, 2))
  return { s, dir, jobsDir, dataDir, configPath, addJob }
}

function job(id, steps, extra = {}) {
  return { id, name: `Test ${id}`, trigger: { type: 'every', every: '1h' }, steps, ...extra }
}

async function until(fn, timeout = 4000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = fn()
    if (value) return value
    await Bun.sleep(40)
  }
  throw new Error('condition did not become true')
}

async function rejectsCode(promise, code) {
  try {
    await promise
  } catch (error) {
    expect(error.code).toBe(code)
    return
  }
  throw new Error(`expected rejection with code ${code}`)
}

function spawnServe(configPath, env) {
  return Bun.spawn([process.execPath, cli, '--config', configPath, 'serve'], {
    cwd: resolve(configPath, '..'),
    env: { ...env, HOME: resolve(configPath, '..'), PATH: process.env.PATH },
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

test('runs steps in order, pins a snapshot, keeps memory across runs, and lists history', async () => {
  const { s, dataDir, addJob } = setup('basic')
  try {
    addJob(job('memo', [{ id: 'save', type: 'set', key: 'memo', value: spec.memory.value }]))
    reports.notice(s, `${spec.missed.notice_prefix}memo`, 'missed run at 2026-01-01T00:00:00.000Z', 'run')
    const first = await engine.run(s, 'memo')
    expect(reports.status(s).messages.some(message => message.id === `${spec.missed.notice_prefix}memo`)).toBe(false)
    expect(first).toMatchObject({
      workflow_id: 'memo',
      workflow_version: spec.basic.version,
      trigger: spec.basic.trigger,
      state: spec.basic.state,
      output: spec.basic.output,
    })
    expect(first.steps).toHaveLength(1)
    expect(first.steps[0]).toMatchObject({ id: 'save', type: 'set', state: spec.basic.step_state, output: spec.basic.output })
    expect(existsSync(join(dataDir, 'runs', first.id, 'src', 'memo.json'))).toBe(true)

    addJob(job('memo', [{ id: 'check', type: 'assert', condition: { path: 'memory.memo', op: 'eq', value: spec.memory.value } }]))
    const second = await engine.run(s, 'memo')
    expect(second.state).toBe(spec.memory.state)
    expect(second.id).not.toBe(first.id)
    expect(second.steps[0].output).toEqual({ ok: true })

    const latest = engine.history(s, 'memo', spec.history.limit)
    expect(latest).toHaveLength(spec.history.length)
    expect(latest[0].id).toBe(second.id)
    expect(engine.history(s, 'memo').map(run => run.id)).toEqual([second.id, first.id])
    expect(engine.history(s)).toHaveLength(2)
  } finally {
    s.db.close()
  }
})

test('config and agent jobs with the same id do not share memory', async () => {
  const { s, dataDir, addJob } = setup('memory-source')
  try {
    const agentDir = join(dataDir, 'agent-jobs')
    writeFileSync(join(agentDir, 'shared.json'), JSON.stringify(job('shared', [
      { id: 'save', type: 'set', key: 'memo', value: spec.memory.value },
    ])))
    expect((await engine.run(s, 'shared')).state).toBe(spec.memory.state)
    rmSync(join(agentDir, 'shared.json'))
    addJob(job('shared', [
      { id: 'check', type: 'assert', condition: { path: 'memory.memo', op: 'falsy' } },
    ]))
    const configRun = await engine.run(s, 'shared')
    expect(configRun.state).toBe(spec.memory.state)
    expect(configRun.source).toBe('config')
  } finally {
    s.db.close()
  }
})

test('config allow_overlap applies when a job does not set it', async () => {
  const { s, addJob } = setup('config-overlap', { allow_overlap: true, max_parallel: 2 })
  try {
    addJob(job('overlap', [{ id: 'work', type: 'shell', command: 'sleep 0.2; printf done' }]))
    const first = engine.run(s, 'overlap')
    await Bun.sleep(40)
    const second = await engine.run(s, 'overlap')
    expect(second.state).toBe('succeeded')
    expect((await first).state).toBe('succeeded')
    expect(engine.history(s, 'overlap')).toHaveLength(2)
  } finally {
    s.db.close()
  }
})

test('waiting releases a slot, blocks overlap, and resumes the same run after completion', async () => {
  const { s, addJob } = setup('wait', { max_parallel: 1 })
  try {
    addJob(job('waiter', [
      { id: 'ask', type: 'live_message', chat: spec.wait.chat, text: spec.wait.text, expires_ms: 60000 },
      { id: 'after', type: 'set', value: '{{steps.ask}}' },
    ]))
    addJob(job('quick', [{ id: 'ok', type: 'set', value: 'free' }]))
    const waiting = await engine.run(s, 'waiter')
    expect(waiting.state).toBe('waiting')
    expect(waiting.steps[0]).toMatchObject({ id: 'ask', state: spec.wait.step_state })
    expect(typeof waiting.wait_key).toBe('string')

    expect((await engine.run(s, 'quick')).state).toBe(spec.basic.state)
    await rejectsCode(engine.run(s, 'waiter'), spec.busy.code)

    const delivery = waits.claim(s, spec.wait.chat)
    expect(delivery).toMatchObject({ text: spec.wait.text })
    const done = waits.done(s, delivery.id, delivery.lease, spec.wait.result)
    expect(done.state).toBe('done')
    const resumed = await engine.run(s, 'waiter')
    expect(resumed.id).toBe(waiting.id)
    expect(resumed.state).toBe(spec.wait.resumed_state)
    expect(resumed.steps).toHaveLength(2)
    expect(resumed.steps[0]).toMatchObject({ id: 'ask', state: 'ok', output: spec.wait.result })
    expect(resumed.output).toEqual(spec.wait.result)
  } finally {
    s.db.close()
  }
})

test('serve resumes an approved waiting run and releases its lock on shutdown', async () => {
  const { s, configPath, addJob } = setup('serve-wait', { max_parallel: 1 })
  try {
    addJob(job('waiter', [
      { id: 'ask', type: 'live_message', chat: spec.wait.chat, text: spec.wait.text, expires_ms: 60000 },
      { id: 'after', type: 'set', value: '{{steps.ask}}' },
    ]))
    const waiting = await engine.run(s, 'waiter')
    const delivery = waits.claim(s, spec.wait.chat)
    waits.done(s, delivery.id, delivery.lease, spec.wait.result)
    const proc = spawnServe(configPath, process.env)
    try {
      const run = await until(() => {
        const current = engine.history(s, 'waiter', 1)[0]
        return current?.state === 'succeeded' ? current : null
      })
      expect(run.id).toBe(waiting.id)
      expect(run.output).toEqual(spec.wait.result)
    } finally {
      proc.kill('SIGTERM')
      const code = await proc.exited
      expect(code).toBe(143)
    }
    expect(existsSync(join(s.config.data_dir, 'serve.lock'))).toBe(false)
  } finally {
    s.db.close()
  }
})

test('failed runs release slots, do not stop other jobs, and set one failure notice', async () => {
  const { s, addJob } = setup('failure', { max_parallel: 1 })
  try {
    addJob(job('slow', [{ id: 'work', type: 'shell', command: 'sleep 0.35; printf done' }]))
    addJob(job('fail', [{ id: 'bad', type: 'shell', command: 'exit 3' }]))
    addJob(job('ok', [{ id: 'ok', type: 'set', value: 'fine' }]))

    const running = engine.run(s, 'slow')
    await Bun.sleep(60)
    await rejectsCode(engine.run(s, 'slow'), spec.busy.code)
    await rejectsCode(engine.run(s, 'ok'), spec.busy.code)
    expect((await running).state).toBe('succeeded')

    const failed = await engine.run(s, 'fail')
    expect(failed.state).toBe(spec.failure.state)
    expect(failed.steps[0].state).toBe('failed')
    const status = reports.status(s)
    expect(status.state).toBe('attention')
    expect(status.messages.some(message => message.id === `${spec.failure.notice_prefix}fail`)).toBe(true)

    const ok = await engine.run(s, 'ok')
    expect(ok.state).toBe(spec.failure.other_state)
  } finally {
    s.db.close()
  }
})

test('cancelRuns closes a waiting run and its wait', async () => {
  const { s, addJob } = setup('cancel')
  try {
    addJob(job('cancelable', [
      { id: 'ask', type: 'live_message', chat: spec.wait.chat, text: spec.wait.text, expires_ms: 60000 },
    ]))
    const waiting = await engine.run(s, 'cancelable')
    expect(waiting.state).toBe('waiting')
    const cancelled = engine.cancelRuns(s, 'cancelable')
    expect(cancelled).toContain(waiting.id)
    const run = engine.history(s, 'cancelable', 1)[0]
    expect(run.state).toBe('cancelled')
    expect(waits.status(s, waiting.wait_key).state).toBe('expired')
    expect(engine.cancelRuns(s, 'cancelable')).toEqual([])
  } finally {
    s.db.close()
  }
})

test('an expired waiting step fails its run and lets the next run start', async () => {
  const { s, addJob } = setup('expire')
  try {
    addJob(job('expire', [
      { id: 'ask', type: 'live_message', chat: spec.wait.chat, text: spec.wait.text, expires_ms: 250 },
    ]))
    const waiting = await engine.run(s, 'expire')
    expect(waiting.state).toBe('waiting')
    await Bun.sleep(330)
    const ended = await engine.run(s, 'expire')
    expect(ended.id).toBe(waiting.id)
    expect(ended.state).toBe(spec.expired.state)
    expect(ended.error).toContain(spec.expired.suffix)
    expect(ended.steps[0].state).toBe('failed')
    expect(engine.history(s, 'expire')).toHaveLength(1)
  } finally {
    s.db.close()
  }
})

function insertOrphan(s, runId, status, steps, options = {}) {
  const now = Date.now()
  const snapshot = join(s.config.data_dir, 'snapshot-' + runId)
  mkdirSync(snapshot, { recursive: true })
  const definition = { id: runId, name: runId, trigger: { type: 'every', every: '1h' }, steps: steps.map(step => step.step) }
  s.db.prepare(
    `INSERT INTO engine_runs(
      id, workflow_id, workflow_version, trigger_kind, source, source_dir, snapshot_dir,
      definition_json, inputs_json, context_json, status, current_step_index, slot, owner, pid,
      cancel_requested, created_at, started_at, updated_at, heartbeat_at, lease_until
    ) VALUES (?, ?, 1, 'manual', 'config', ?, ?, ?, '{}', '{"steps":{}}', ?, 0, ?, ?, ?, 0, ?, ?, ?, ?, NULL)`,
  ).run(
    runId, runId, snapshot, snapshot, JSON.stringify(definition), status,
    options.slot ?? null, options.owner ?? 'dead-owner', options.pid ?? deadPid, now, now, now, now,
  )
  for (const [index, item] of steps.entries()) {
    s.db.prepare(
      `INSERT INTO engine_run_steps(run_id, step_index, step_id, type, state, retry_on_crash, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(runId, index, item.step.id, item.step.type, item.state, item.retry ?? null, now)
  }
  if (options.slot !== undefined && options.slot !== null) {
    s.db.prepare(
      'INSERT INTO engine_slots(slot, run_id, owner, pid, lease_until, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(options.slot, runId, options.owner ?? 'dead-owner', options.pid ?? deadPid, now, now)
  }
}

test('serve skips a trigger missed by more than the cutoff and warns once', async () => {
  const { s, configPath, addJob } = setup('missed')
  try {
    addJob(job('late', [{ id: 'save', type: 'set', value: 'never' }]))
    const entries = jobs.sync(s)
    expect(entries.some(entry => entry.job?.id === 'late')).toBe(true)
    s.db.prepare('UPDATE jobs_state SET next_at = ? WHERE id = ?').run(Date.now() - 120000, 'late')
    const proc = spawnServe(configPath, process.env)
    try {
      const message = await until(() => reports.status(s).messages.find(item => item.id === `${spec.missed.notice_prefix}late`))
      expect(message.text.startsWith(spec.missed.log_text)).toBe(true)
      const second = spawnServe(configPath, process.env)
      expect(await second.exited).toBe(spec.busy.code)
      await Bun.sleep(350)
      expect(reports.status(s).messages.filter(item => item.id === `${spec.missed.notice_prefix}late`)).toHaveLength(1)
      expect(engine.history(s, 'late')).toEqual([])
    } finally {
      proc.kill('SIGTERM')
      expect(await proc.exited).toBe(143)
    }
  } finally {
    s.db.close()
  }
})

test('serve recovers orphans by retry_on_crash, fails claiming runs, and frees dead slots', async () => {
  const { s, configPath, dataDir } = setup('recovery', { max_parallel: 1 })
  try {
    writeFileSync(join(dataDir, 'serve.lock'), JSON.stringify({ pid: deadPid, token: 'stale', started_at: 1 }))
    insertOrphan(s, 'orphan-safe', 'running', [
      { step: { id: 'save', type: 'set', value: 'recovered' }, state: 'running', retry: 'safe' },
    ], { slot: 0 })
    insertOrphan(s, 'orphan-never', 'running', [
      { step: { id: 'send', type: 'shell', command: 'exit 9' }, state: 'running', retry: 'never' },
    ])
    insertOrphan(s, 'orphan-claim', 'claiming', [])

    const proc = spawnServe(configPath, process.env)
    try {
      await until(() => {
        const states = Object.fromEntries(engine.history(s).map(run => [run.id, run.state]))
        return states['orphan-safe'] === 'succeeded' && states['orphan-never'] === 'failed' && states['orphan-claim'] === 'failed'
      })
    } finally {
      proc.kill('SIGTERM')
      expect(await proc.exited).toBe(143)
    }
    const byId = Object.fromEntries(engine.history(s).map(run => [run.id, run]))
    expect(byId['orphan-safe'].state).toBe(spec.recovery.safe_state)
    expect(byId['orphan-safe'].output).toBe('recovered')
    expect(byId['orphan-never'].state).toBe(spec.recovery.failed_state)
    expect(byId['orphan-never'].error).toBe(spec.recovery.never_error)
    expect(byId['orphan-never'].steps[0].state).toBe('failed')
    expect(byId['orphan-claim'].error).toBe(spec.recovery.claim_error)
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM engine_slots').get().n).toBe(0)
    const messages = reports.status(s).messages.map(message => message.id)
    expect(messages).toContain('failed:orphan-never')
    expect(messages).toContain('failed:orphan-claim')
  } finally {
    s.db.close()
  }
})
