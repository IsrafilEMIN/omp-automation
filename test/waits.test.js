import { test, expect, afterAll } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as waits from '../waits/index.js'
import * as reports from '../reports/index.js'
import spec from '../spec/waits.json'

const root = mkdtempSync(join(tmpdir(), 'waits-'))
const fixture = join(root, 'mcp-fixture.mjs')
writeFileSync(fixture, `
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const controlPath = process.env.WAITS_CONTROL
const callsPath = process.env.WAITS_CALLS
const server = process.env.WAITS_SERVER || 'phone'
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const control = () => {
  try { return JSON.parse(readFileSync(controlPath, 'utf8')) } catch { return {} }
}
const record = (tool, args) => {
  if (callsPath) appendFileSync(callsPath, JSON.stringify({ server, tool, args }) + '\\n')
}
async function result(tool, args) {
  record(tool, args)
  const c = control()
  if (server === 'legacy') {
    if (tool === 'asks_create') return { ask: c.create ?? { id: c.ask?.id, status: 'open' } }
    if (tool === 'asks_get') return { ask: c.ask }
    return { error: 'unknown tool' }
  }
  if (c.gate && String(args.summary ?? '').startsWith('slow')) {
    while (!existsSync(c.gate)) await pause(20)
  }
  if (c.sleep_ms) await pause(c.sleep_ms)
  if (c.error) return { error: c.error }
  const value = { decision: c.decision ?? 'pending' }
  if (c.digest === 'match' || c.digest === undefined) value.digest = args.digest
  else if (c.digest !== null) value.digest = c.digest
  if (c.ticket !== undefined) value.ticket = c.ticket
  return value
}
const send = (id, value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: value }) + '\\n')
const reply = (id, value) => {
  if (value && value.error) {
    send(id, { isError: true, content: [{ type: 'text', text: String(value.error) }] })
    return
  }
  send(id, { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value })
}
const rl = createInterface({ input: process.stdin })
let chain = Promise.resolve()
rl.on('line', line => {
  if (!line.trim()) return
  chain = chain.then(async () => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.method === 'initialize') {
      send(message.id, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'waits-fixture', version: '1' },
      })
    } else if (message.method === 'notifications/initialized') {
      return
    } else if (message.method === 'tools/list') {
      send(message.id, { tools: [] })
    } else if (message.method === 'tools/call') {
      reply(message.id, await result(message.params?.name, message.params?.arguments || {}))
    } else if (message.id !== undefined) {
      send(message.id, {})
    }
  }).catch(() => {})
})
`, { mode: 0o700 })

let counter = 0
afterAll(() => rmSync(root, { recursive: true, force: true }))

function newDir(name) {
  const dir = join(root, `${++counter}-${name}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function openS(dir, config = {}) {
  const db = new Database(join(dir, 'waits.sqlite'), { create: true, strict: true })
  const s = { db, config: { data_dir: dir, mcp_auth_file: join(dir, 'mcp-auth.json'), ...config } }
  reports.init(s)
  waits.init(s)
  return s
}

function setup(name, config = {}) {
  const dir = newDir(name)
  return { s: openS(dir, config), dir }
}

function fake(name, { server = 'phone', control = {}, config = {} } = {}) {
  const dir = newDir(name)
  const controlPath = join(dir, 'control.json')
  const callsPath = join(dir, 'calls.jsonl')
  writeFileSync(controlPath, JSON.stringify(control))
  const mcpPath = join(dir, 'mcp.json')
  const entry = {
    type: 'stdio',
    command: [process.execPath, fixture],
    env: { WAITS_CONTROL: controlPath, WAITS_CALLS: callsPath, WAITS_SERVER: server },
  }
  writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [server]: entry } }))
  const defaults = server === 'phone' ? { approval_server: 'phone', approval_tool: 'decide' } : {}
  const s = openS(dir, { mcp_config: mcpPath, ...defaults, ...config })
  return {
    s,
    dir,
    control(value) {
      writeFileSync(controlPath, JSON.stringify(value))
    },
    calls() {
      if (!existsSync(callsPath)) return []
      return readFileSync(callsPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    },
  }
}

function failure(fn) {
  try {
    fn()
    return null
  } catch (error) {
    return { code: error.code, message: String(error.message) }
  }
}

async function waitFor(check, limit = 5000) {
  const end = Date.now() + limit
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error('timed out waiting for condition')
    await Bun.sleep(15)
  }
}

function lastError(s, key) {
  return s.db.prepare('SELECT last_error FROM waits WHERE key = ?').get(key)?.last_error
}

async function dueAndPoll(s, key) {
  await waitFor(() => s.db.prepare('SELECT check_until FROM waits WHERE key = ?').get(key)?.check_until === null)
  s.db.prepare('UPDATE waits SET next_poll_at = 0 WHERE key = ?').run(key)
  await waits.poll(s)
}

test('approval input validation rejects bad values with code 78', () => {
  for (const item of spec.invalid.approval) {
    const needsConfig = item.case !== 'missing settings'
    const { s } = setup(`invalid-approval-${item.case}`, needsConfig ? { approval_server: 'phone', approval_tool: 'decide' } : {})
    try {
      const now = Date.now()
      const args = [spec.job_id, spec.digest, spec.summary, now + spec.ttl_ms, {}]
      if (item.case === 'past until') args[3] = now - spec.ttl_ms
      if (item.case === 'empty summary') args[2] = ' '
      if (item.case === 'unknown option') args[4] = { surprise: true }
      if (item.case === 'partial legacy') {
        args[4] = { server: spec.legacy.server, get_tool: spec.legacy.get_tool, request: spec.legacy.request }
      }
      if (item.case === 'bad request') {
        args[4] = { server: spec.legacy.server, create_tool: spec.legacy.create_tool, get_tool: spec.legacy.get_tool, request: [] }
      }
      if (item.case === 'bad poll') args[4] = { poll_ms: 0 }
      if (item.case === 'bad timeout') args[4] = { timeout_ms: -1 }
      if (item.case === 'empty digest') args[1] = ''
      if (item.case === 'empty job') args[0] = ''
      const error = failure(() => waits.approval(s, ...args))
      expect(error, item.case).not.toBeNull()
      expect(error.code, item.case).toBe(item.code)
      expect(error.message, item.case).toContain(item.detail)
    } finally {
      s.db.close()
    }
  }
})

test('message, done, status and empty claim validation match the spec', () => {
  for (const item of spec.invalid.message) {
    const { s } = setup(`invalid-message-${item.case}`)
    try {
      const now = Date.now()
      const args = [spec.chat, spec.message_text, now + spec.ttl_ms, null]
      if (item.case === 'empty chat') args[0] = ' '
      if (item.case === 'empty text') args[1] = ' '
      if (item.case === 'past until') args[2] = now - spec.ttl_ms
      if (item.case === 'empty job') args[3] = ''
      const error = failure(() => waits.send(s, ...args))
      expect(error, item.case).not.toBeNull()
      expect(error.code, item.case).toBe(item.code)
      expect(error.message, item.case).toContain(item.detail)
    } finally {
      s.db.close()
    }
  }

  const { s } = setup('invalid-done')
  try {
    const until = Date.now() + spec.ttl_ms
    const { key } = waits.send(s, spec.chat, spec.message_text, until)
    const delivery = waits.claim(s, spec.chat)

    const unknown = failure(() => waits.done(s, 'not-a-message', 'lease', {}))
    expect(unknown).not.toBeNull()
    expect(unknown.code).toBe(spec.invalid.done[0].code)
    expect(unknown.message).toContain(spec.invalid.done[0].detail)

    const circular = {}
    circular.self = circular
    const badResult = failure(() => waits.done(s, key, delivery.lease, circular))
    expect(badResult).not.toBeNull()
    expect(badResult.code).toBe(spec.invalid.done[1].code)
    expect(badResult.message).toContain(spec.invalid.done[1].detail)

    const wrong = failure(() => waits.done(s, key, 'wrong-lease', spec.result))
    expect(wrong).not.toBeNull()
    expect(wrong.code).toBe(spec.invalid.done[2].code)
    expect(wrong.message).toContain(spec.invalid.done[2].detail)

    const unknownWait = failure(() => waits.status(s, 'not-a-wait'))
    expect(unknownWait).not.toBeNull()
    expect(unknownWait.code).toBe(spec.invalid.status.code)
    expect(unknownWait.message).toContain(spec.invalid.status.detail)

    const empty = failure(() => waits.claim(s, 'empty-chat'))
    expect(empty).not.toBeNull()
    expect(empty.code).toBe(spec.invalid.claim.code)
    expect(empty.message).toContain(spec.invalid.claim.detail)
  } finally {
    s.db.close()
  }
})

test('single-tool approval requires a matching digest and clears its warning', async () => {
  const fakeSrv = fake('single-approval', {
    control: { decision: 'approved', digest: spec.other_digest },
  })
  const { s } = fakeSrv
  try {
    const until = Date.now() + spec.ttl_ms
    const wait = waits.approval(s, spec.job_id, spec.digest, spec.summary, until, {
      poll_ms: spec.poll_ms,
      timeout_ms: spec.timeout_ms,
    })
    expect(wait.key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(wait.until).toBe(until)
    const notice = reports.status(s).messages.find(message => message.id === spec.notice.prefix + wait.key)
    expect(notice).toMatchObject({ text: spec.notice.text, do: spec.notice.action })

    await waits.poll(s)
    await waitFor(() => lastError(s, wait.key)?.includes('digest'))
    expect(waits.status(s, wait.key)).toEqual({ state: spec.states.waiting, output: null, until })
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + wait.key)).toBe(true)
    expect(fakeSrv.calls()).toHaveLength(1)
    expect(fakeSrv.calls()[0]).toMatchObject({ server: 'phone', tool: 'decide' })
    expect(fakeSrv.calls()[0].args).toEqual({
      id: wait.key,
      digest: spec.digest,
      summary: spec.summary,
      expires_at: new Date(until).toISOString(),
    })

    fakeSrv.control({ decision: 'pending', digest: 'match' })
    await dueAndPoll(s, wait.key)
    await waitFor(() => lastError(s, wait.key) === null)
    expect(waits.status(s, wait.key).state).toBe(spec.states.waiting)

    fakeSrv.control({ decision: 'approved', digest: 'match', ticket: spec.single.response.ticket })
    await dueAndPoll(s, wait.key)
    await waitFor(() => waits.status(s, wait.key).state === spec.states.approved)
    expect(waits.status(s, wait.key)).toEqual({
      state: spec.states.approved,
      output: spec.single.output,
      until,
    })
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + wait.key)).toBe(false)
    expect(fakeSrv.calls()).toHaveLength(3)
  } finally {
    s.db.close()
  }
})

test('a slow approval server does not block another approval or expiry', async () => {
  const fakeSrv = fake('slow-approval', {
    control: { decision: 'approved', digest: 'match', gate: '' },
  })
  const { s } = fakeSrv
  const gate = join(fakeSrv.dir, 'gate')
  try {
    fakeSrv.control({ decision: 'approved', digest: 'match', gate })
    const until = Date.now() + spec.long_ttl_ms
    const slow = waits.approval(s, spec.job_id, spec.digest, 'slow approval', until, {
      poll_ms: spec.poll_ms,
      timeout_ms: spec.timeout_ms,
    })
    const fast = waits.approval(s, spec.job_id, spec.digest, 'fast approval', until, {
      poll_ms: spec.poll_ms,
      timeout_ms: spec.timeout_ms,
    })
    const polled = waits.poll(s)
    const timely = await Promise.race([polled.then(() => true), Bun.sleep(300).then(() => false)])
    expect(timely).toBe(true)
    await waitFor(() => waits.status(s, fast.key).state === spec.states.approved)
    await waitFor(() => fakeSrv.calls().some(call => call.args.summary === 'slow approval'))
    expect(waits.status(s, slow.key).state).toBe(spec.states.waiting)

    const soonUntil = Date.now() + 1000
    const soon = waits.approval(s, spec.job_id, spec.digest, 'expire me', soonUntil, {
      poll_ms: spec.poll_ms,
      timeout_ms: spec.timeout_ms,
    })
    const ended = await waits.poll(s, soonUntil)
    expect(ended.some(item => item.key === soon.key && item.state === spec.states.expired)).toBe(true)
    expect(waits.status(s, soon.key, soonUntil)).toEqual({
      state: spec.states.expired,
      output: null,
      until: soonUntil,
    })
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + soon.key)).toBe(false)

    writeFileSync(gate, 'go')
    await waitFor(() => waits.status(s, slow.key).state === spec.states.approved)
    await waitFor(() => s.db.prepare('SELECT check_until FROM waits WHERE key = ?').get(slow.key)?.check_until === null)
  } finally {
    if (existsSync(gate)) rmSync(gate)
    s.db.close()
  }
})

test('legacy two-tool approval preserves ask ids, binding, and approved output', async () => {
  const fakeSrv = fake('legacy-approval', {
    server: 'legacy',
    control: {
      create: { id: spec.legacy.ask_id, status: 'open' },
      ask: spec.legacy.wrong_id,
    },
  })
  const { s } = fakeSrv
  try {
    const until = Date.now() + spec.ttl_ms
    const options = {
      server: spec.legacy.server,
      create_tool: spec.legacy.create_tool,
      get_tool: spec.legacy.get_tool,
      request: spec.legacy.request,
      poll_ms: spec.poll_ms,
      timeout_ms: spec.timeout_ms,
    }
    const first = waits.approval(s, spec.job_id, spec.digest, spec.summary, until, options)
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + first.key)).toBe(true)
    await waits.poll(s)
    await waitFor(() => s.db.prepare('SELECT ask_id FROM waits WHERE key = ?').get(first.key)?.ask_id === spec.legacy.ask_id)
    expect(fakeSrv.calls().find(call => call.tool === 'asks_create').args).toEqual(spec.legacy.request)

    await dueAndPoll(s, first.key)
    await waitFor(() => lastError(s, first.key)?.includes('returned ask'))
    expect(waits.status(s, first.key).state).toBe(spec.states.waiting)

    fakeSrv.control({
      create: { id: spec.legacy.ask_id, status: 'open' },
      ask: spec.legacy.denied,
    })
    await dueAndPoll(s, first.key)
    await waitFor(() => waits.status(s, first.key).state === spec.states.denied)
    expect(waits.status(s, first.key)).toEqual({ state: spec.states.denied, output: null, until })
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + first.key)).toBe(false)

    const secondAsk = { ...spec.legacy.approved, id: spec.legacy.ask_id_two }
    fakeSrv.control({
      create: { id: spec.legacy.ask_id_two, status: 'open' },
      ask: { ...secondAsk, digest: spec.other_digest },
    })
    const second = waits.approval(s, spec.job_id, spec.digest, spec.summary, until, options)
    await dueAndPoll(s, second.key)
    await waitFor(() => s.db.prepare('SELECT ask_id FROM waits WHERE key = ?').get(second.key)?.ask_id === spec.legacy.ask_id_two)
    await dueAndPoll(s, second.key)
    await waitFor(() => lastError(s, second.key)?.includes('digest'))
    expect(waits.status(s, second.key).state).toBe(spec.states.waiting)

    fakeSrv.control({
      create: { id: spec.legacy.ask_id_two, status: 'open' },
      ask: secondAsk,
    })
    await dueAndPoll(s, second.key)
    await waitFor(() => waits.status(s, second.key).state === spec.states.approved)
    const result = waits.status(s, second.key)
    expect(result).toEqual({
      state: spec.states.approved,
      output: {
        status: 'approved',
        ask_id: spec.legacy.ask_id_two,
        digest: spec.digest,
        ask: secondAsk,
      },
      until,
    })
    expect(Object.keys(result.output).sort()).toEqual(spec.legacy.output_keys)
    expect(fakeSrv.calls().filter(call => call.tool === 'asks_get').at(-1).args).toEqual({ id: spec.legacy.ask_id_two })
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + second.key)).toBe(false)
  } finally {
    s.db.close()
  }
})

test('chat cannot answer approvals and cancel closes only open waits', async () => {
  const fakeSrv = fake('cancel-and-bypass', {
    control: { decision: 'pending', digest: 'match' },
  })
  const { s } = fakeSrv
  try {
    const until = Date.now() + spec.long_ttl_ms
    const approvalWait = waits.approval(s, spec.job_id, spec.digest, spec.summary, until)
    const createWait = waits.approval(s, spec.create_job_id, spec.digest, 'create agent job', until)
    const messageWait = waits.send(s, spec.chat, spec.message_text, until, spec.job_id)

    const wrongId = failure(() => waits.done(s, approvalWait.key, 'not-a-lease', spec.result))
    expect(wrongId).not.toBeNull()
    expect(wrongId.code).toBe(78)
    expect(waits.status(s, approvalWait.key).state).toBe(spec.states.waiting)

    const delivery = waits.claim(s, spec.chat)
    expect(delivery.id).toBe(messageWait.key)
    expect(waits.status(s, approvalWait.key).state).toBe(spec.states.waiting)
    waits.done(s, delivery.id, delivery.lease, spec.result)

    const closed = waits.cancel(s, spec.job_id)
    expect(closed).toEqual([approvalWait.key])
    expect(waits.status(s, approvalWait.key)).toEqual({
      state: spec.states.expired,
      output: null,
      until,
    })
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + approvalWait.key)).toBe(false)
    expect(waits.cancel(s, spec.job_id)).toEqual([])

    const queued = waits.send(s, spec.chat, spec.second_message_text, until, spec.create_job_id)
    const closedCreate = waits.cancel(s, spec.create_job_id)
    expect(closedCreate.sort()).toEqual([createWait.key, queued.key].sort())
    expect(waits.status(s, createWait.key).state).toBe(spec.states.expired)
    expect(waits.status(s, queued.key).state).toBe(spec.states.expired)
    const empty = failure(() => waits.claim(s, spec.chat))
    expect(empty).not.toBeNull()
    expect(empty.code).toBe(75)

    const soonUntil = Date.now() + spec.ttl_ms
    const soon = waits.approval(s, spec.job_id + '-soon', spec.digest, 'soon', soonUntil)
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + soon.key)).toBe(true)
    expect(waits.status(s, soon.key, soonUntil)).toEqual({
      state: spec.states.expired,
      output: null,
      until: soonUntil,
    })
    expect(reports.status(s).messages.some(message => message.id === spec.notice.prefix + soon.key)).toBe(false)
  } finally {
    s.db.close()
  }
})

test('message leases prevent duplicates, redeliver after expiry, and finish once', () => {
  const { s } = setup('message-lease')
  try {
    const until = Date.now() + spec.long_ttl_ms
    const send = waits.send(s, spec.chat, spec.message_text, until)
    expect(send.until).toBe(until)
    expect(send.key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(waits.status(s, send.key)).toEqual({ state: spec.states.waiting, output: null, until })
    expect(reports.status(s).state).toBe('ok')

    const before = Date.now()
    const delivery = waits.claim(s, spec.chat)
    const after = Date.now()
    expect(delivery).toMatchObject({
      id: send.key,
      key: send.key,
      chat: spec.chat,
      text: spec.message_text,
      until,
      attempts: 1,
    })
    expect(delivery.lease).toBeTruthy()
    expect(delivery.lease_until).toBeGreaterThan(before + spec.lease_ms - 1000)
    expect(delivery.lease_until).toBeLessThanOrEqual(after + spec.lease_ms)
    expect(waits.status(s, send.key).state).toBe(spec.states.waiting)
    expect(failure(() => waits.claim(s, spec.chat)).code).toBe(75)

    const wrong = failure(() => waits.done(s, send.key, 'wrong-lease', spec.result))
    expect(wrong).not.toBeNull()
    expect(wrong.code).toBe(75)

    const finished = waits.done(s, send.key, delivery.lease, spec.result)
    expect(finished).toMatchObject({
      id: send.key,
      key: send.key,
      chat: spec.chat,
      text: spec.message_text,
      state: spec.states.done,
      result: spec.result,
      until,
    })
    expect(waits.status(s, send.key)).toEqual({ state: spec.states.approved, output: spec.result, until })
    expect(failure(() => waits.claim(s, spec.chat)).code).toBe(75)
    expect(failure(() => waits.done(s, send.key, delivery.lease, spec.result)).code).toBe(75)
  } finally {
    s.db.close()
  }
})

test('expired lease redelivers the same message with a new token', () => {
  const { s } = setup('lease-expiry')
  try {
    const t = Date.now()
    const until = t + spec.long_ttl_ms
    const send = waits.send(s, spec.chat, spec.message_text, until)
    const first = waits.claim(s, spec.chat, t)
    expect(first.lease_until).toBe(t + spec.lease_ms)
    expect(failure(() => waits.claim(s, spec.chat, t + spec.lease_ms - 1)).code).toBe(75)

    const second = waits.claim(s, spec.chat, t + spec.lease_ms + 1)
    expect(second.id).toBe(first.id)
    expect(second.lease).not.toBe(first.lease)
    expect(second.attempts).toBe(2)
    expect(second.lease_until).toBe(t + spec.lease_ms + 1 + spec.lease_ms)

    const stale = failure(() => waits.done(s, first.id, first.lease, spec.result, t + spec.lease_ms + 2))
    expect(stale).not.toBeNull()
    expect(stale.code).toBe(75)

    const finished = waits.done(s, second.id, second.lease, spec.result, t + spec.lease_ms + 2)
    expect(finished.state).toBe(spec.states.done)
    expect(waits.status(s, send.key)).toEqual({ state: spec.states.approved, output: spec.result, until })
  } finally {
    s.db.close()
  }
})

test('expired messages are never delivered and cannot be completed', async () => {
  const { s } = setup('message-expiry')
  try {
    const t = Date.now()
    const until = t + 2000
    const send = waits.send(s, spec.chat, spec.message_text, until)
    const delivery = waits.claim(s, spec.chat, t)
    const ended = await waits.poll(s, until)
    expect(ended.some(item => item.key === send.key && item.state === spec.states.expired)).toBe(true)
    expect(waits.status(s, send.key, until)).toEqual({ state: spec.states.expired, output: null, until })
    expect(failure(() => waits.claim(s, spec.chat, until)).code).toBe(75)
    expect(failure(() => waits.done(s, send.key, delivery.lease, spec.result, until)).code).toBe(75)
  } finally {
    s.db.close()
  }
})
