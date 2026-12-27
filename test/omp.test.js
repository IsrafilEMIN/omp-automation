import { afterAll, afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import extension from '../omp/index.js'
import spec from '../spec/omp.json'

const root = mkdtempSync(join(tmpdir(), 'omp-ext-test-'))
const binDir = join(root, 'bin')
const cliPath = join(binDir, spec.program)
const logPath = join(root, 'calls.jsonl')
const planPath = join(root, 'plan.json')
const originalPath = process.env.PATH
const originalConfig = process.env[spec.config_env]
const originalWorker = process.env[spec.worker_env]

mkdirSync(binDir, { recursive: true })
writeFileSync(cliPath, `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const logFile = ${JSON.stringify(logPath)}
const planFile = ${JSON.stringify(planPath)}
const plan = JSON.parse(readFileSync(planFile, 'utf8'))
let rest = args.slice()
const ci = rest.indexOf('--config')
if (ci >= 0) rest.splice(ci, 2)
const ji = rest.indexOf('--json')
if (ji >= 0) rest.splice(ji, 1)
const key = rest.join(' ')
appendFileSync(logFile, JSON.stringify({ args, rest, key }) + '\\n')
const lines = readFileSync(logFile, 'utf8').trim().split('\\n').filter(Boolean).map(l => JSON.parse(l))
const match = Object.keys(plan.routes || {})
  .filter(prefix => key === prefix || key.startsWith(prefix + ' '))
  .sort((a, b) => b.length - a.length)[0]
const entries = match ? plan.routes[match] : []
const count = match ? lines.filter(l => l.key === match || l.key.startsWith(match + ' ')).length : 0
const reply = entries.length ? entries[Math.min(count - 1, entries.length - 1)] : { code: 0, stdout: '{}' }
if (reply.delay_ms) await Bun.sleep(reply.delay_ms)
if (reply.stdout) process.stdout.write(reply.stdout)
if (reply.stderr) process.stderr.write(reply.stderr)
process.exit(reply.code ?? 0)
`)
chmodSync(cliPath, 0o755)

async function waitFor(check, timeoutMs = 2000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for test condition')
    await Bun.sleep(20)
  }
}

function resetHarness(routes = {}, env = {}) {
  writeFileSync(logPath, '')
  writeFileSync(planPath, JSON.stringify({ routes }))
  process.env.PATH = `${binDir}:${originalPath || ''}`
  if (Object.hasOwn(env, spec.config_env)) {
    if (env[spec.config_env] === undefined) delete process.env[spec.config_env]
    else process.env[spec.config_env] = env[spec.config_env]
  } else {
    process.env[spec.config_env] = spec.config_path
  }
  if (Object.hasOwn(env, spec.worker_env)) {
    if (env[spec.worker_env] === undefined) delete process.env[spec.worker_env]
    else process.env[spec.worker_env] = env[spec.worker_env]
  } else {
    delete process.env[spec.worker_env]
  }
}

function readCalls() {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function fakeZod() {
  const schema = () => ({ optional: () => schema() })
  return {
    object: shape => shape,
    string: schema,
    number: schema,
    boolean: schema,
    unknown: schema,
    record: schema,
  }
}

function createApi() {
  const tools = new Map()
  const handlers = new Map()
  const sent = []
  let sendError = null
  const api = {
    zod: fakeZod(),
    registerTool(tool) { tools.set(tool.name, tool) },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    async sendUserMessage(text) {
      if (sendError) throw sendError
      sent.push(text)
    },
  }
  return { api, tools, handlers, sent, setSendError(error) { sendError = error } }
}

function createCtx({ mode = 'tui', sessionId = spec.live.session_id } = {}) {
  const warnings = []
  const intervals = []
  const cleared = []
  let nextTimer = 1
  return {
    warnings,
    intervals,
    cleared,
    ctx: {
      mode,
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify(text, level) { warnings.push({ text, level }) } },
      setInterval(fn, ms) {
        const id = nextTimer++
        intervals.push({ id, fn, ms })
        return id
      },
      clearTimer(id) { cleared.push(id) },
    },
  }
}

afterEach(() => {
  process.env.PATH = originalPath
  if (originalConfig === undefined) delete process.env[spec.config_env]
  else process.env[spec.config_env] = originalConfig
  if (originalWorker === undefined) delete process.env[spec.worker_env]
  else process.env[spec.worker_env] = originalWorker
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

test('worker sessions register no tools, hooks, or CLI calls', () => {
  resetHarness({}, { [spec.worker_env]: spec.worker_value })
  const harness = createApi()
  extension(harness.api)
  expect(harness.tools.size).toBe(0)
  expect(harness.handlers.size).toBe(0)
  expect(readCalls()).toEqual([])
})

test('registers all 11 tools and forwards each call through CLI with prefix config', async () => {
  const routes = {}
  for (const item of spec.tools) {
    routes[item.argv.join(' ')] = [{ code: 0, stdout: JSON.stringify(item.response) }]
  }
  resetHarness(routes)
  const harness = createApi()
  extension(harness.api)
  expect(harness.tools.size).toBe(spec.tool_count)
  expect([...harness.tools.values()].every(tool => tool.loadMode === spec.load_mode)).toBe(true)
  for (const item of spec.tools) {
    const result = await harness.tools.get(item.name).execute('call', item.params)
    expect(result.details).toEqual(item.response)
    expect(JSON.parse(result.content[0].text)).toEqual(item.response)
  }
  expect(readCalls().map(call => call.args)).toEqual(
    spec.tools.map(item => ['--config', spec.config_path, '--json', ...item.argv]),
  )
})

test('missing config env never calls CLI and warns on session start', async () => {
  resetHarness({}, { [spec.config_env]: undefined })
  const harness = createApi()
  const ui = createCtx({ mode: 'print' })
  extension(harness.api)
  const result = await harness.tools.get('automation_list').execute('call', {})
  expect(result.details.error).toContain(spec.config_env)
  expect(result.content[0].text).toContain('error:')
  for (const fn of harness.handlers.get('session_start')) await fn({}, ui.ctx)
  expect(ui.warnings).toEqual([{ text: spec.status_failed_text, level: 'warning' }])
  expect(readCalls()).toEqual([])
})

test('create refuses non-JSON workflow without calling CLI', async () => {
  resetHarness()
  const harness = createApi()
  extension(harness.api)
  const result = await harness.tools.get('automation_create').execute('call', { workflow: 'not-a-file.yml' })
  expect(result.content[0].text).toContain('error:')
  expect(readCalls()).toEqual([])
})

for (const item of spec.status_cases) {
  test(`status: ${item.name}`, async () => {
    resetHarness({
      status: [{ code: item.code, stdout: item.stdout, delay_ms: item.delay_ms }],
    })
    const harness = createApi()
    const ui = createCtx({ mode: 'print' })
    extension(harness.api)
    for (const fn of harness.handlers.get('session_start')) await fn({}, ui.ctx)
    expect(ui.warnings).toEqual(item.warnings.map(text => ({ text, level: 'warning' })))
  })
}

test('live polling claims default and session UUID, sends messages, completes delivered only, and stops on shutdown', async () => {
  const { session_id, default_message, session_message, done_result } = spec.live
  resetHarness({
    status: [{ code: 0, stdout: '{"format":1,"state":"ok","messages":[]}' }],
    [`message next ${spec.default_chat}`]: [
      { code: 0, stdout: JSON.stringify(default_message) },
      { code: 75, stdout: '{"code":75,"error":"empty"}' },
    ],
    [`message next ${session_id}`]: [
      { code: 0, stdout: JSON.stringify(session_message) },
      { code: 75, stdout: '{"code":75,"error":"empty"}' },
    ],
    'message done': [{ code: 0, stdout: '{"state":"done"}' }],
  })
  const harness = createApi()
  const ui = createCtx({ mode: 'tui', sessionId: session_id })
  extension(harness.api)
  for (const fn of harness.handlers.get('session_start')) await fn({}, ui.ctx)
  await waitFor(() => readCalls().filter(call => call.rest[0] === 'message' && call.rest[1] === 'done').length >= 2)
  expect(harness.sent).toEqual([default_message.text, session_message.text])
  const doneCalls = readCalls().filter(call => call.rest[0] === 'message' && call.rest[1] === 'done')
  expect(doneCalls.map(call => call.rest)).toEqual([
    ['message', 'done', default_message.id, default_message.lease, done_result],
    ['message', 'done', session_message.id, session_message.lease, done_result],
  ])
  expect(ui.intervals.length).toBe(1)
  expect(ui.intervals[0].ms).toBe(spec.poll_interval_ms)
  for (const fn of harness.handlers.get('session_shutdown')) await fn({}, ui.ctx)
  expect(ui.cleared).toEqual([ui.intervals[0].id])
  const before = readCalls().length
  ui.intervals[0].fn()
  await Bun.sleep(50)
  expect(readCalls().length).toBe(before)
})

test('failed sendUserMessage leaves lease open without calling message done', async () => {
  const { session_id, default_message } = spec.live
  resetHarness({
    status: [{ code: 0, stdout: '{"format":1,"state":"ok","messages":[]}' }],
    [`message next ${spec.default_chat}`]: [{ code: 0, stdout: JSON.stringify(default_message) }],
    [`message next ${session_id}`]: [{ code: 75, stdout: '{"code":75,"error":"empty"}' }],
  })
  const harness = createApi()
  harness.setSendError(new Error('chat busy'))
  const ui = createCtx({ mode: 'tui', sessionId: session_id })
  extension(harness.api)
  for (const fn of harness.handlers.get('session_start')) await fn({}, ui.ctx)
  await waitFor(() => readCalls().some(call => call.key === `message next ${session_id}`))
  expect(harness.sent).toEqual([])
  expect(readCalls().some(call => call.rest[0] === 'message' && call.rest[1] === 'done')).toBe(false)
})

test('overlapping poll ticks are ignored while a poll is in flight', async () => {
  const { session_id } = spec.live
  resetHarness({
    status: [{ code: 0, stdout: '{"format":1,"state":"ok","messages":[]}' }],
    [`message next ${spec.default_chat}`]: [{ code: 75, delay_ms: 120, stdout: '{"code":75,"error":"empty"}' }],
    [`message next ${session_id}`]: [{ code: 75, stdout: '{"code":75,"error":"empty"}' }],
  })
  const harness = createApi()
  const ui = createCtx({ mode: 'tui', sessionId: session_id })
  extension(harness.api)
  for (const fn of harness.handlers.get('session_start')) await fn({}, ui.ctx)
  ui.intervals[0].fn()
  ui.intervals[0].fn()
  await waitFor(() => readCalls().some(call => call.key === `message next ${session_id}`))
  const defaultPolls = readCalls().filter(call => call.key === `message next ${spec.default_chat}`)
  expect(defaultPolls.length).toBe(1)
  for (const fn of harness.handlers.get('session_shutdown')) await fn({}, ui.ctx)
})
