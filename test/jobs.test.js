import { test, expect, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import cases from '../spec/jobs.json'
import { open } from '../core.js'
import * as jobs from '../jobs/index.js'
import * as waits from '../waits/index.js'
import * as reports from '../reports/index.js'

const root = mkdtempSync(join(tmpdir(), 'jobs-test-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let sequence = 0
function makeEnv() {
  const dir = join(root, `case-${++sequence}`)
  const source = join(dir, 'source')
  const data = join(dir, 'data')
  const agent = join(data, 'agent-jobs')
  mkdirSync(source, { recursive: true })
  mkdirSync(agent, { recursive: true })
  const s = open({
    data_dir: data,
    agent_jobs_dir: agent,
    source_dirs: [source],
    max_parallel: 4,
    allow_overlap: false,
    log_days: 30,
    mcp_auth_file: join(data, 'mcp-auth.json'),
  })
  return { s, source, agent, data, dir, close: () => s.db.close() }
}

function copy(value) {
  return structuredClone(value)
}

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
}

function thrown(fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('expected an error')
}

function openWaits(s, jobId) {
  return s.db.prepare("SELECT COUNT(*) AS n FROM waits WHERE job_id = ? AND state IN ('waiting', 'claimed')").get(jobId).n
}

function approve(s, key) {
  const now = Date.now()
  s.db.prepare("UPDATE waits SET state = 'approved', response_json = '{}', completed_at = ?, updated_at = ? WHERE key = ?")
    .run(now, now, key)
  reports.clear(s, `approval:${key}`)
}

function deny(s, key) {
  const now = Date.now()
  s.db.prepare("UPDATE waits SET state = 'denied', response_json = '{}', completed_at = ?, updated_at = ? WHERE key = ?")
    .run(now, now, key)
  reports.clear(s, `approval:${key}`)
}

test('check normalizes jobs and rejects invalid fields, steps and past times', () => {
  const job = jobs.check(cases.base)
  expect(job).toMatchObject({
    schema: 1,
    id: cases.base.id,
    version: 1,
    name: cases.base.name,
    trigger: cases.base.trigger,
  })
  expect(job.steps).toEqual(cases.base.steps)
  expect(job.paused).toBeUndefined()
  for (const item of Object.values(cases.invalid)) {
    const error = thrown(() => jobs.check(copy(item.raw)))
    expect(error.code).toBe(78)
    expect(error.message).toContain(item.detail)
  }
  const legacy = jobs.check(cases.configApproval, Date.now(), { source: 'config' })
  expect(legacy.steps[0].type).toBe('approval')
  const agentError = thrown(() => jobs.check(cases.configApproval, Date.now(), { source: 'agent' }))
  expect(agentError.code).toBe(78)
  expect(agentError.message).toContain('ask')
  expect(agentError.message).toContain('legacy approval')
})

test('inputs resolve declared values and reject bad names, types and ranges', () => {
  const job = jobs.check({ ...copy(cases.base), inputs: copy(cases.sandboxInputs) })
  expect(jobs.inputs(job, {})).toEqual(cases.inputs.defaults)
  expect(jobs.inputs(job, { limit: cases.inputs.min })).toEqual({ limit: cases.inputs.min })
  expect(jobs.inputs(job, { limit: cases.inputs.max })).toEqual({ limit: cases.inputs.max })
  expect(jobs.inputs(job, { limit: 4, extra: 2.5 })).toEqual(cases.inputs.result)
  for (const [given, part] of [
    [{ other: 1 }, cases.errors.inputUnknown],
    [{ constructor: 1 }, cases.errors.inputUnknown],
    [{ limit: '5' }, cases.errors.inputType],
    [{ limit: null }, cases.errors.inputType],
    [{ limit: true }, cases.errors.inputType],
    [{ limit: [5] }, cases.errors.inputType],
    [{ limit: cases.inputs.tooLow }, cases.errors.inputRange],
    [{ limit: cases.inputs.tooHigh }, cases.errors.inputRange],
  ]) {
    const error = thrown(() => jobs.inputs(job, given))
    expect(error.code).toBe(78)
    expect(error.message).toContain(part)
  }
  expect(thrown(() => jobs.inputs(job, [5])).code).toBe(78)
  const plain = jobs.check(cases.base)
  expect(jobs.inputs(plain, {})).toEqual({})
  expect(thrown(() => jobs.inputs(plain, { limit: 5 })).message).toContain(cases.errors.inputUnknown)
})

test('loads yml yaml json sources, isolates bad files and clears notices', () => {
  const env = makeEnv()
  const { s, source } = env
  try {
    write(join(source, 'alpha.json'), { ...copy(cases.base), id: 'alpha', name: 'Alpha' })
    write(join(source, 'beta.yml'), 'id: beta\nname: Beta\ntrigger: {type: every, every: 5m}\nsteps:\n  - {id: greet, type: set, value: hello}\n')
    write(join(source, 'gamma.yaml'), JSON.stringify({ ...copy(cases.base), id: 'gamma', name: 'Gamma' }))
    write(join(source, 'broken.json'), { ...copy(cases.base), id: 'broken', surprise: true })
    const list = jobs.sync(s)
    expect(list.map(entry => entry.job.id)).toEqual(['alpha', 'beta', 'gamma'])
    for (const entry of list) {
      expect(entry.source).toBe('config')
      expect(entry.dir).toBe(source)
      expect(entry.paused).toBe(false)
      expect(entry.done).toBe(false)
      expect(typeof entry.next_at).toBe('number')
    }
    const status = reports.status(s)
    expect(status.state).toBe('attention')
    expect(JSON.stringify(status)).toContain('broken.json')
    expect(JSON.stringify(status)).toContain(cases.errors.invalidFile)
    expect(JSON.stringify(status)).not.toContain(source)
    const listing = jobs.list(s)
    expect(listing.map(item => item.id)).toEqual(['alpha', 'beta', 'gamma'])
    expect(listing[0]).toMatchObject({ id: 'alpha', source: 'config', status: 'active', paused: false, done: false })
    expect(listing[0].steps).toEqual(['greet:set'])
    expect(listing[0].dir).toBeUndefined()
    unlinkSync(join(source, 'broken.json'))
    expect(jobs.sync(s).map(entry => entry.job.id)).toEqual(['alpha', 'beta', 'gamma'])
    expect(reports.status(s)).toMatchObject({ state: 'ok', messages: [] })
  } finally {
    env.close()
  }
})

test('config jobs are read-only, win name conflicts and track runtime pauses', () => {
  const env = makeEnv()
  const { s, source, agent } = env
  try {
    const configJob = { ...copy(cases.base), id: 'shared', name: 'Shared config' }
    const agentJob = {
      ...copy(cases.base),
      id: 'shared',
      name: 'Shared agent',
      steps: [{ id: 'greet', type: 'set', value: 'agent' }],
    }
    const configPath = join(source, 'shared.json')
    const agentPath = join(agent, 'shared.json')
    write(configPath, configJob)
    write(agentPath, agentJob)
    let list = jobs.sync(s)
    expect(list).toHaveLength(1)
    expect(list[0].source).toBe('config')
    expect(list[0].job.name).toBe('Shared config')
    expect(reports.status(s).messages.some(message => message.id === 'job:shadow:shared')).toBe(true)
    expect(JSON.stringify(reports.status(s))).toContain(cases.errors.shadow)
    for (const action of ['change', 'delete']) {
      const error = thrown(() => jobs.mutate(s, action, 'shared', action === 'change' ? { ...copy(cases.base), id: 'shared' } : undefined))
      expect(error.code).toBe(2)
      expect(error.message).toContain(cases.errors.configReadOnly)
    }
    const before = readFileSync(configPath, 'utf8')
    const paused = jobs.mutate(s, 'pause', 'shared')
    expect(paused.paused).toBe(true)
    expect(paused.next_at).toBeNull()
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(jobs.sync(s)[0].paused).toBe(true)
    const resumed = jobs.mutate(s, 'resume', 'shared')
    expect(resumed.paused).toBe(false)
    expect(typeof resumed.next_at).toBe('number')
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    unlinkSync(configPath)
    list = jobs.sync(s)
    expect(list).toHaveLength(1)
    expect(list[0].source).toBe('agent')
    expect(list[0].job.name).toBe('Shared agent')
    expect(reports.status(s).messages.some(message => message.id === 'job:shadow:shared')).toBe(false)
    expect(readFileSync(agentPath, 'utf8')).toContain('Shared agent')
  } finally {
    env.close()
  }
})

test('duplicate ids are isolated and reported until one file is removed', () => {
  const env = makeEnv()
  const { s, source, agent } = env
  try {
    write(join(source, 'a.json'), { ...copy(cases.base), id: 'dup', name: 'Dup A' })
    write(join(source, 'b.yml'), JSON.stringify({ ...copy(cases.base), id: 'dup', name: 'Dup B' }))
    expect(jobs.sync(s)).toEqual([])
    expect(JSON.stringify(reports.status(s))).toContain(cases.errors.collision)
    unlinkSync(join(source, 'b.yml'))
    expect(jobs.sync(s).map(entry => entry.job.id)).toEqual(['dup'])
    expect(reports.status(s).messages).toEqual([])
    write(join(agent, 'a.json'), { ...copy(cases.base), id: 'agent-dup', name: 'Agent A' })
    write(join(agent, 'b.yaml'), JSON.stringify({ ...copy(cases.base), id: 'agent-dup', name: 'Agent B' }))
    expect(jobs.sync(s).some(entry => entry.job.id === 'agent-dup')).toBe(false)
    expect(JSON.stringify(reports.status(s))).toContain(cases.errors.collision)
    unlinkSync(join(agent, 'b.yaml'))
    expect(jobs.sync(s).find(entry => entry.job.id === 'agent-dup')?.source).toBe('agent')
  } finally {
    env.close()
  }
})

test('relative at keeps its deadline and advance skips missed every slots', () => {
  const env = makeEnv()
  const { s, source } = env
  try {
    write(join(source, 'later.json'), {
      ...copy(cases.base),
      id: 'later',
      name: 'Later',
      trigger: { type: 'at', at: cases.relativeAt },
    })
    write(join(source, 'clock.json'), {
      ...copy(cases.base),
      id: 'clock',
      name: 'Clock',
      trigger: { type: 'every', every: cases.cadence.every },
    })
    write(join(source, 'past.json'), {
      ...copy(cases.base),
      id: 'past',
      name: 'Past',
      trigger: { type: 'at', at: '2000-01-01T00:00:00Z' },
    })
    const before = Date.now()
    let entries = jobs.sync(s)
    const later = entries.find(entry => entry.job.id === 'later')
    const clock = entries.find(entry => entry.job.id === 'clock')
    expect(entries.find(entry => entry.job.id === 'past')).toBeUndefined()
    expect(later.next_at).toBeGreaterThanOrEqual(before + 20 * 60000 - 1000)
    expect(later.next_at).toBeLessThanOrEqual(Date.now() + 20 * 60000 + 1000)
    const firstDeadline = later.next_at
    expect(jobs.sync(s).find(entry => entry.job.id === 'later').next_at).toBe(firstDeadline)
    expect(jobs.advance(s, later, firstDeadline - 1)).toBe(false)
    expect(jobs.advance(s, later, firstDeadline)).toBe(true)
    expect(jobs.advance(s, later, firstDeadline)).toBe(false)
    entries = jobs.sync(s)
    expect(entries.find(entry => entry.job.id === 'later')).toMatchObject({ done: true, next_at: null })
    expect(jobs.sync(s).find(entry => entry.job.id === 'later')).toMatchObject({ done: true, next_at: null })
    expect(jobs.list(s).find(item => item.id === 'later')).toMatchObject({ done: true, status: 'done' })
    expect(jobs.mutate(s, 'resume', 'later')).toMatchObject({ paused: false, done: true, next_at: null })
    const planned = clock.next_at
    expect(jobs.advance(s, clock, planned - 1)).toBe(false)
    expect(jobs.advance(s, clock, planned)).toBe(true)
    const clock2 = jobs.sync(s).find(entry => entry.job.id === 'clock')
    expect(clock2.next_at).toBe(planned + cases.cadence.intervalMs)
    expect(jobs.advance(s, clock2, clock2.next_at + cases.cadence.intervalMs)).toBe(true)
    const clock3 = jobs.sync(s).find(entry => entry.job.id === 'clock')
    expect(clock3.next_at).toBe(planned + 3 * cases.cadence.intervalMs)
    expect(reports.status(s).messages.some(message => message.id === 'job:file:config:0:past.json')).toBe(true)
  } finally {
    env.close()
  }
})

test('ends_at is inclusive and limits future schedules', () => {
  const env = makeEnv()
  const { s, source } = env
  try {
    const at = new Date(Date.now() + 60000).toISOString()
    write(join(source, 'exact.json'), {
      ...copy(cases.base),
      id: 'exact',
      trigger: { type: 'at', at },
      ends_at: at,
    })
    write(join(source, 'blocked.json'), {
      ...copy(cases.base),
      id: 'blocked',
      trigger: { type: 'at', at: 'in 20 minutes' },
      ends_at: new Date(Date.now() + 10 * 60000).toISOString(),
    })
    const entries = jobs.sync(s)
    const exact = entries.find(entry => entry.job.id === 'exact')
    const blocked = entries.find(entry => entry.job.id === 'blocked')
    expect(exact).toBeTruthy()
    expect(exact.next_at).toBe(Date.parse(at))
    expect(jobs.advance(s, exact, exact.next_at)).toBe(cases.ends.inclusive)
    expect(jobs.sync(s).find(entry => entry.job.id === 'exact').done).toBe(true)
    expect(blocked).toBeTruthy()
    expect(blocked.next_at).toBeNull()
    expect(blocked.done).toBe(cases.ends.blocked)
  } finally {
    env.close()
  }
})

test('agent create change delete and shell approval lifecycle', () => {
  const env = makeEnv()
  const { s, agent } = env
  try {
    const created = jobs.mutate(s, 'create', 'demo', copy(cases.base))
    expect(created).toMatchObject({ id: 'demo', source: 'agent', created: true, paused: false, done: false })
    expect(created.job.version).toBe(1)
    expect(existsSync(join(agent, 'demo.json'))).toBe(true)
    const bad = thrown(() => jobs.mutate(s, 'create', undefined, { ...copy(cases.base), id: 'bad', surprise: true }))
    expect(bad.code).toBe(78)
    expect(bad.message).toContain(cases.errors.unknownField)
    expect(existsSync(join(agent, 'bad.json'))).toBe(false)
    const paused = jobs.mutate(s, 'pause', 'demo')
    expect(paused.paused).toBe(true)
    expect(paused.next_at).toBeNull()
    const changed = jobs.mutate(s, 'change', 'demo', { ...copy(cases.base), name: 'Demo v2' })
    expect(changed).toMatchObject({ id: 'demo', changed: true, previous_version: 1, paused: true })
    expect(changed.job.version).toBe(2)
    const resumed = jobs.mutate(s, 'resume', 'demo')
    expect(resumed.paused).toBe(false)
    expect(typeof resumed.next_at).toBe('number')
    const shellError = thrown(() => jobs.mutate(s, 'create', undefined, copy(cases.shell)))
    expect(shellError.code).toBe(78)
    expect(shellError.message).toContain(cases.errors.needsApproval)
    expect(existsSync(join(agent, 'shell-demo.json'))).toBe(false)
    const promptError = thrown(() => jobs.mutate(s, 'create', undefined, copy(cases.promptCommand)))
    expect(promptError.code).toBe(78)
    expect(promptError.message).toContain(cases.errors.needsApproval)
    expect(existsSync(join(agent, 'prompt-demo.json'))).toBe(false)
    s.config.approval_server = 'phone'
    s.config.approval_tool = 'ask'
    const waiting = jobs.mutate(s, 'create', undefined, copy(cases.shell))
    expect(waiting).toMatchObject({ id: 'shell-demo', action: 'create', status: 'waiting' })
    expect(existsSync(join(agent, 'shell-demo.json'))).toBe(false)
    expect(waits.status(s, waiting.key).state).toBe('waiting')
    expect(jobs.sync(s).some(entry => entry.job.id === 'shell-demo')).toBe(false)
    expect(openWaits(s, 'create:shell-demo')).toBe(1)
    jobs.sync(s)
    expect(openWaits(s, 'create:shell-demo')).toBe(1)
    approve(s, waiting.key)
    let entry = jobs.sync(s).find(item => item.job.id === 'shell-demo')
    expect(entry?.source).toBe('agent')
    expect(entry.job.version).toBe(1)
    expect(existsSync(join(agent, 'shell-demo.json'))).toBe(true)
    expect(waits.status(s, waiting.key).state).toBe('approved')
    const waitChange = jobs.mutate(s, 'change', 'shell-demo', { ...copy(cases.shell), name: 'Shell v2' })
    expect(waitChange).toMatchObject({
      id: 'shell-demo',
      action: 'change',
      status: 'waiting',
      previous_version: 1,
    })
    expect(JSON.parse(readFileSync(join(agent, 'shell-demo.json'), 'utf8')).name).toBe('Shell demo')
    entry = jobs.sync(s).find(item => item.job.id === 'shell-demo')
    expect(entry.job.name).toBe('Shell demo')
    expect(entry.job.version).toBe(1)
    approve(s, waitChange.key)
    entry = jobs.sync(s).find(item => item.job.id === 'shell-demo')
    expect(entry.job.name).toBe('Shell v2')
    expect(entry.job.version).toBe(2)
    const safeChange = jobs.mutate(s, 'change', 'shell-demo', {
      ...copy(cases.base),
      id: 'shell-demo',
      name: 'Safe v3',
    })
    expect(safeChange).toMatchObject({ id: 'shell-demo', changed: true, previous_version: 2 })
    expect(safeChange.job.version).toBe(3)
    expect(safeChange.job.steps[0].type).toBe('set')
    const deleted = jobs.mutate(s, 'delete', 'shell-demo')
    expect(deleted).toEqual({ id: 'shell-demo', deleted: true })
    expect(existsSync(join(agent, 'shell-demo.json'))).toBe(false)
    expect(jobs.sync(s).some(item => item.job.id === 'shell-demo')).toBe(false)
    expect(thrown(() => jobs.mutate(s, 'delete', 'shell-demo')).code).toBe(78)
  } finally {
    env.close()
  }
})

test('manual agent placement asks once and does not spam approvals', () => {
  const env = makeEnv()
  const { s, agent } = env
  try {
    s.config.approval_server = 'phone'
    s.config.approval_tool = 'ask'
    const manual = { ...copy(cases.shell), id: 'manual', name: 'Manual shell' }
    const path = join(agent, 'manual.yml')
    write(path, manual)
    expect(jobs.sync(s).some(entry => entry.job.id === 'manual')).toBe(false)
    let pending = s.db.prepare("SELECT * FROM jobs_pending WHERE id = 'manual'").get()
    expect(pending).toBeTruthy()
    expect(pending.manual).toBe(1)
    expect(pending.state).toBe('waiting')
    expect(openWaits(s, 'create:manual')).toBe(1)
    jobs.sync(s)
    jobs.sync(s)
    expect(openWaits(s, 'create:manual')).toBe(1)
    expect(jobs.sync(s).some(entry => entry.job.id === 'manual')).toBe(false)
    const second = { ...manual, name: 'Manual shell v2' }
    write(path, second)
    jobs.sync(s)
    expect(openWaits(s, 'create:manual')).toBe(1)
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM waits WHERE job_id = 'create:manual'").get().n).toBe(2)
    const pending2 = s.db.prepare("SELECT * FROM jobs_pending WHERE id = 'manual'").get()
    expect(pending2.digest).not.toBe(pending.digest)
    expect(pending2.key).not.toBe(pending.key)
    deny(s, pending2.key)
    jobs.sync(s)
    jobs.sync(s)
    expect(openWaits(s, 'create:manual')).toBe(0)
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM waits WHERE job_id = 'create:manual'").get().n).toBe(2)
    expect(reports.status(s).messages.some(message => message.id === 'job:approval:manual')).toBe(true)
    expect(JSON.stringify(reports.status(s))).toContain(cases.errors.denied)
    const deleted = jobs.mutate(s, 'delete', 'manual')
    expect(deleted).toEqual({ id: 'manual', deleted: true })
    expect(existsSync(path)).toBe(false)
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM jobs_pending WHERE id = 'manual'").get().n).toBe(0)
    expect(reports.status(s).messages.some(message => message.id === 'job:approval:manual')).toBe(false)
    jobs.sync(s)
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM waits WHERE job_id = 'create:manual'").get().n).toBe(2)
    write(join(agent, 'legacy.json'), cases.configApproval)
    expect(jobs.sync(s).some(entry => entry.job.id === cases.configApproval.id)).toBe(false)
    expect(JSON.stringify(reports.status(s))).toContain('legacy.json')
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM jobs_pending WHERE id = ?").get(cases.configApproval.id).n).toBe(0)
  } finally {
    env.close()
  }
})

test('unreadable config folder warns and preserves config state and precedence', () => {
  const env = makeEnv()
  const { s, source, agent } = env
  try {
    write(join(source, 'shared.json'), { ...copy(cases.base), id: 'shared', name: 'Shared config' })
    write(join(agent, 'shared.json'), {
      ...copy(cases.base),
      id: 'shared',
      name: 'Shared agent',
      steps: [{ id: 'greet', type: 'set', value: 'agent' }],
    })
    let entries = jobs.sync(s)
    expect(entries).toHaveLength(1)
    expect(entries[0].source).toBe('config')
    const firstNext = entries[0].next_at
    const away = join(env.dir, 'source-away')
    renameSync(source, away)
    entries = jobs.sync(s)
    expect(entries.some(entry => entry.job.id === 'shared')).toBe(false)
    const status = reports.status(s)
    expect(status.messages.some(message => message.id === 'job:folder:config:0')).toBe(true)
    expect(status.messages.some(message => message.id === 'job:shadow:shared')).toBe(true)
    expect(JSON.stringify(status)).not.toContain(source)
    const row = s.db.prepare("SELECT source, next_at FROM jobs_state WHERE id = 'shared'").get()
    expect(row?.source).toBe('config')
    expect(row?.next_at).toBe(firstNext)
    expect(thrown(() => jobs.mutate(s, 'delete', 'shared')).code).toBe(2)
    expect(thrown(() => jobs.mutate(s, 'change', 'shared', { ...copy(cases.base), id: 'shared' })).code).toBe(2)
    expect(thrown(() => jobs.mutate(s, 'pause', 'shared')).code).toBe(78)
    const held = s.db.prepare("SELECT source, next_at, paused FROM jobs_state WHERE id = 'shared'").get()
    expect(held?.source).toBe('config')
    expect(held?.next_at).toBe(firstNext)
    expect(held?.paused).toBe(0)
    renameSync(away, source)
    entries = jobs.sync(s)
    expect(entries.find(entry => entry.job.id === 'shared')?.source).toBe('config')
    expect(entries.find(entry => entry.job.id === 'shared')?.next_at).toBe(firstNext)
    expect(reports.status(s).messages.some(message => message.id === 'job:folder:config:0')).toBe(false)
    expect(reports.status(s).messages.some(message => message.id === 'job:shadow:shared')).toBe(true)
  } finally {
    env.close()
  }
})

test('unreadable agent folder warns and preserves agent state', () => {
  const env = makeEnv()
  const { s, agent } = env
  try {
    const created = jobs.mutate(s, 'create', 'keeper', { ...copy(cases.base), id: 'keeper', name: 'Keeper' })
    expect(created.created).toBe(true)
    const firstNext = jobs.sync(s).find(entry => entry.job.id === 'keeper').next_at
    const away = join(env.dir, 'agent-away')
    renameSync(agent, away)
    expect(jobs.sync(s).some(entry => entry.job.id === 'keeper')).toBe(false)
    expect(reports.status(s).messages.some(message => message.id === 'job:folder:agent')).toBe(true)
    const row = s.db.prepare("SELECT source, next_at FROM jobs_state WHERE id = 'keeper'").get()
    expect(row?.source).toBe('agent')
    expect(row?.next_at).toBe(firstNext)
    renameSync(away, agent)
    const restored = jobs.sync(s).find(entry => entry.job.id === 'keeper')
    expect(restored?.source).toBe('agent')
    expect(restored?.next_at).toBe(firstNext)
    expect(reports.status(s).messages.some(message => message.id === 'job:folder:agent')).toBe(false)
  } finally {
    env.close()
  }
})

test('config shadow clears old agent failure and missed notices only for discarded state', () => {
  const env = makeEnv()
  const { s, source } = env
  try {
    const created = jobs.mutate(s, 'create', 'shared', { ...copy(cases.base), id: 'shared', name: 'Agent job' })
    expect(created.created).toBe(true)
    reports.notice(s, 'failed:shared', 'old agent failure', 'check history')
    reports.notice(s, 'missed:shared', 'old missed run', 'run job')
    let messages = reports.status(s).messages
    expect(messages.some(message => message.id === 'failed:shared')).toBe(true)
    expect(messages.some(message => message.id === 'missed:shared')).toBe(true)
    write(join(source, 'shared.json'), { ...copy(cases.base), id: 'shared', name: 'Config job' })
    const entries = jobs.sync(s)
    expect(entries.find(entry => entry.job.id === 'shared')?.source).toBe('config')
    messages = reports.status(s).messages
    expect(messages.some(message => message.id === 'failed:shared')).toBe(false)
    expect(messages.some(message => message.id === 'missed:shared')).toBe(false)
    expect(messages.some(message => message.id === 'job:shadow:shared')).toBe(true)
    reports.notice(s, 'failed:shared', 'config failure', 'check history')
    jobs.sync(s)
    expect(reports.status(s).messages.some(message => message.id === 'failed:shared' && message.text === 'config failure')).toBe(true)
  } finally {
    env.close()
  }
})

test('templates render values and installing commands waits for approval', () => {
  const env = makeEnv()
  const { s, source, agent } = env
  try {
    write(join(source, 'templates', 'demo.yml'), JSON.stringify(cases.template))
    write(join(source, 'templates', 'bad.json'), 'bad: [open')
    const listed = jobs.templates(s)
    expect(listed.find(item => item.name === 'demo')).toMatchObject({
      id: cases.template.id,
      title: cases.templateExpected.title,
      description: cases.templateExpected.description,
      defaults: cases.templateExpected.defaults,
      required_config: cases.templateExpected.required_config,
    })
    expect(listed.find(item => item.name === 'bad').error).toBeTruthy()
    const missing = thrown(() => jobs.install(s, 'demo', {}, false))
    expect(missing.code).toBe(78)
    expect(missing.message).toContain(cases.errors.requiredTag)
    const installed = jobs.install(s, 'demo', { tag: 'v1' })
    expect(installed).toMatchObject({
      id: 'tpl-demo',
      source: 'agent',
      paused: true,
      next_at: null,
      done: false,
      start: false,
    })
    expect(installed.job.steps[0].value).toBe(cases.templateExpected.value)
    expect(installed.job.description).toBeUndefined()
    expect(existsSync(join(agent, 'tpl-demo.json'))).toBe(true)
    expect(jobs.mutate(s, 'delete', 'tpl-demo').deleted).toBe(true)
    const started = jobs.install(s, 'demo', { tag: 'v2' }, true)
    expect(started).toMatchObject({ id: 'tpl-demo', paused: false, start: true })
    expect(typeof started.next_at).toBe('number')
    expect(started.job.steps[0].value).toBe('hello-v2')
    write(join(source, 'templates', 'shelltpl.json'), JSON.stringify(cases.templateShell))
    const unknown = thrown(() => jobs.install(s, 'missing', {}))
    expect(unknown.code).toBe(78)
    expect(unknown.message).toContain(cases.errors.noTemplate)
    const noApproval = thrown(() => jobs.install(s, 'shelltpl', { word: 'ok' }, true))
    expect(noApproval.code).toBe(78)
    expect(noApproval.message).toContain(cases.errors.needsApproval)
    expect(existsSync(join(agent, 'shell-tpl.json'))).toBe(false)
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM jobs_pending WHERE id = 'shell-tpl'").get().n).toBe(0)
    s.config.approval_server = 'phone'
    s.config.approval_tool = 'ask'
    const waiting = jobs.install(s, 'shelltpl', { word: 'ok' }, true)
    expect(waiting).toMatchObject({ id: 'shell-tpl', action: 'install', status: 'waiting', start: true })
    expect(existsSync(join(agent, 'shell-tpl.json'))).toBe(false)
    expect(waits.status(s, waiting.key).state).toBe('waiting')
    const cancelled = jobs.mutate(s, 'delete', 'shell-tpl')
    expect(cancelled.deleted).toBe(true)
    expect(waits.status(s, waiting.key).state).toBe('expired')
    expect(existsSync(join(agent, 'shell-tpl.json'))).toBe(false)
  } finally {
    env.close()
  }
})
