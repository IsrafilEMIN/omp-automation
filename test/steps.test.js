import { test, expect, afterAll } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import cases from '../spec/steps.json'
import { execute, validateStep } from '../steps/index.js'
import * as waits from '../waits/index.js'
import * as reports from '../reports/index.js'

const roots = []
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }) })
const temp = (name = 'steps-') => {
  const dir = mkdtempSync(join(tmpdir(), name))
  roots.push(dir)
  return dir
}

function state(config = {}) {
  const dir = config.data_dir ?? temp()
  const s = { db: new Database(':memory:', { strict: true }), config: { data_dir: dir, ...config } }
  reports.init(s)
  waits.init(s)
  return s
}

function context(extra = {}) {
  return {
    run: { id: 'run-1', workflow_id: 'job', workflow_version: 1, trigger: 'manual' },
    steps: {},
    inputs: {},
    memory: {},
    ...extra,
  }
}

function refused(fn, code, detail) {
  let error
  try { fn() } catch (caught) { error = caught }
  expect(error).toBeDefined()
  expect(error.code).toBe(code)
  if (detail) expect(error.message).toContain(detail)
}

async function rejected(fn, code, detail) {
  let error
  try { await fn() } catch (caught) { error = caught }
  expect(error).toBeDefined()
  expect(error.code).toBe(code)
  if (detail) expect(error.message).toContain(detail)
}

const work = temp('steps-work-')
const dataDir = join(work, 'data')
mkdirSync(dataDir)

test('valid steps keep their existing fields and new fields', () => {
  for (const entry of cases.valid) expect(() => validateStep(entry.step), entry.id).not.toThrow()
})

test('invalid steps are refused with code 78 and the field', () => {
  for (const entry of cases.invalid) refused(() => validateStep(entry.step), entry.code, entry.detail)
})

test('template preserves typed values and legacy interpolation', async () => {
  for (const entry of cases.render) {
    const result = await execute(state(), entry.step, entry.ctx, work, 60000)
    expect(result, entry.name).toEqual({ output: entry.output })
  }
})

test('set stores values in memory under key or id', async () => {
  for (const entry of cases.set) {
    const ctx = structuredClone(entry.ctx)
    const result = await execute(state(), entry.step, ctx, work, 60000)
    expect(result, entry.name).toEqual({ output: entry.output })
    expect(ctx.memory, entry.name).toEqual(entry.memory)
  }
})

test('when conditions skip without mutating memory or running the step', async () => {
  const ctx = context({ inputs: { ready: false }, memory: { keep: 1 } })
  const result = await execute(state(), { id: 'prep', type: 'set', value: 2, when: { path: 'inputs.ready' } }, ctx, work, 60000)
  expect(result).toEqual({ skipped: true })
  expect(ctx.memory).toEqual({ keep: 1 })
  const passed = await execute(state(), { id: 'prep', type: 'set', value: 2, when: [{ path: 'inputs.ready', op: 'falsy' }] }, ctx, work, 60000)
  expect(passed).toEqual({ output: 2 })
  expect(ctx.memory).toEqual({ keep: 1, prep: 2 })
})

test('assert covers every condition operator', async () => {
  for (const entry of cases.asserts) {
    const step = { id: 'check', type: 'assert', condition: entry.condition }
    const run = () => execute(state(), step, structuredClone(entry.ctx), work, 60000)
    if (entry.pass) expect(await run(), entry.name).toEqual({ output: { ok: true } })
    else await rejected(run, 1, 'assertion failed')
  }
  await rejected(() => execute(state(), { id: 'check', type: 'assert', condition: { path: 'steps.a' }, message: 'named failure' }, { steps: {} }, work, 60000), 1, 'named failure')
})

test('digest hashes canonical selected fields', async () => {
  for (const entry of cases.digest) {
    const result = await execute(state(), entry.step, structuredClone(entry.ctx), work, 60000)
    expect(result.output.value, entry.name).toEqual(entry.value)
    expect(result.output.fields, entry.name).toEqual(entry.fields)
    if (entry.digest) expect(result.output.digest).toBe(entry.digest)
    else expect(result.output.digest).toMatch(/^[a-f0-9]{64}$/)
  }
  await rejected(() => execute(state(), { id: 'd', type: 'digest', from: 'missing' }, context(), work, 60000), 1, 'missing step output')
  await rejected(() => execute(state(), { id: 'd', type: 'digest', from: 'a', fields: ['nope'] }, { steps: { a: {} } }, work, 60000), 1, 'missing field')
})

test('extract reads paths and regex matches, and fails when absent', async () => {
  for (const entry of cases.extract) {
    const result = await execute(state(), entry.step, structuredClone(entry.ctx), work, 60000)
    expect(result, entry.name).toEqual({ output: entry.output })
  }
  await rejected(() => execute(state(), { id: 'e', type: 'extract', from: 'a', path: 'nope' }, { steps: { a: {} } }, work, 60000), 1, 'path is missing')
  await rejected(() => execute(state(), { id: 'e', type: 'extract', from: 'a', regex: 'z+' }, { steps: { a: 'abc' } }, work, 60000), 1, 'did not match')
})

test('shell receives rendered env and stdin, parses JSON, and masks inputs when absent', async () => {
  const cfg = cases.shell
  const step = { id: 'run', type: 'shell', command: cfg.command, env: cfg.env, stdin: cfg.stdin }
  const ctx = context({ steps: { data: cfg.data }, inputs: cfg.inputs })
  expect(await execute(state(), step, ctx, work, 60000)).toEqual({ output: cfg.output })
  expect(await execute(state(), { id: 'run', type: 'shell', command: "printf 'plain\\n'" }, context(), work, 60000)).toEqual({ output: 'plain' })
  const saved = process.env.AUTOMATION_INPUTS
  process.env.AUTOMATION_INPUTS = 'leak'
  try {
    const bare = context()
    delete bare.inputs
    const result = await execute(state(), { id: 'run', type: 'shell', command: 'printf "%s" "${AUTOMATION_INPUTS-none}"' }, bare, work, 60000)
    expect(result).toEqual({ output: 'none' })
  } finally {
    if (saved === undefined) delete process.env.AUTOMATION_INPUTS
    else process.env.AUTOMATION_INPUTS = saved
  }
})

test('shell cwd resolves against passed base and failures keep codes', async () => {
  mkdirSync(join(work, 'sub'))
  const result = await execute(state(), { id: 'where', type: 'shell', command: 'pwd -P', cwd: 'sub' }, context(), work, 60000)
  expect(result.output).toBe(realpathSync(join(work, 'sub')))
  await rejected(() => execute(state(), { id: 'bad', type: 'shell', command: 'echo secret >&2; exit 3' }, context(), work, 60000), 1, 'exited 3')
  await rejected(() => execute(state(), { id: 'slow', type: 'shell', command: 'sleep 5' }, context(), work, 50), 124, 'timed out')
})

const serverScript = join(work, 'fake-mcp.js')
writeFileSync(serverScript, `#!${process.execPath}
let buffer = ''
const out = value => process.stdout.write(JSON.stringify(value) + '\\n')
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk)
  while (buffer.includes('\\n')) {
    const index = buffer.indexOf('\\n')
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.id === undefined) continue
    if (message.method === 'initialize') out({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: {}, serverInfo: { name: 'fake', version: '1' } } })
    else if (message.method === 'tools/call') {
      if (message.params.name === 'slow') continue
      out({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ tool: message.params.name, args: message.params.arguments }) }] } })
    }
  }
}
`)
const mcpConfig = join(work, 'mcp.json')
writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { fake: { command: [process.execPath, serverScript] } } }))
const mcpCases = { server: 'fake', tool: 'echo', args: { who: 'Ada', n: 3 }, output: { tool: 'echo', args: { who: 'Ada', n: 3 } } }

test('mcp renders arguments and passes the effective timeout', async () => {
  const s = state({ mcp_config: mcpConfig, mcp_auth_file: join(work, 'auth.json') })
  const ctx = context({ inputs: { who: 'Ada', n: 3 } })
  const step = { id: 'call', type: 'mcp', server: mcpCases.server, tool: mcpCases.tool, args: { who: '{{inputs.who}}', n: '{{inputs.n}}' } }
  expect(await execute(s, step, ctx, work, 60000)).toEqual({ output: mcpCases.output })
  const slow = { id: 'slow', type: 'mcp', server: mcpCases.server, tool: 'slow', args: {} }
  await rejected(() => execute(s, slow, ctx, work, 300), 124, 'timed out')
})

test('new approval renders summary and digest and registers a configured-server wait', () => {
  const s = state({ approval_server: 'phone', approval_tool: 'ask' })
  const step = {
    id: 'yes', type: 'approval', summary: cases.waits.summary, digest: cases.waits.approval_digest,
    poll_ms: 2000, expires_ms: 60000,
  }
  const ctx = context({ inputs: { name: cases.waits.name } })
  const result = execute(s, step, ctx, work, 123456, 'agent')
  expect(Object.keys(result).sort()).toEqual(['key', 'until'])
  const row = s.db.prepare('SELECT * FROM waits WHERE key = ?').get(result.key)
  expect(row.kind).toBe('approval')
  expect(row.protocol).toBe('single')
  expect(row.summary).toBe('Run report?')
  expect(row.digest).toBe(cases.waits.approval_digest)
  expect(row.server).toBe('phone')
  expect(row.tool).toBe('ask')
  expect(row.job_id).toBe('job')
  expect(row.poll_ms).toBe(2000)
  expect(row.timeout_ms).toBe(123456)
  expect(waits.status(s, result.key).state).toBe('waiting')
  refused(() => execute(state(), step, ctx, work, 60000, 'config'), 78, 'approval_server')
})

test('legacy approval is preserved only for config jobs', () => {
  const s = state()
  const valid = cases.valid.find(entry => entry.id === 'approval-legacy').step
  const step = { ...valid, request: { title: 'Go?' } }
  refused(() => execute(s, step, context(), work, 60000, 'agent'), 78, 'legacy approval')
  refused(() => execute(s, step, context(), work, 60000), 78, 'legacy approval')
  const result = execute(s, step, context(), work, 60000, 'config')
  const row = s.db.prepare('SELECT * FROM waits WHERE key = ?').get(result.key)
  expect(row.protocol).toBe('legacy')
  expect(row.server).toBe('phone')
  expect(row.create_tool).toBe('create')
  expect(row.get_tool).toBe('get')
  expect(row.summary).toBe('Go?')
  expect(JSON.parse(row.request_json)).toEqual({ title: 'Go?' })
  refused(() => execute(s, { ...step, request: '{{steps.x}}' }, { ...context(), steps: { x: 'not object' } }, work, 60000, 'config'), 1, 'non-object request')
  refused(() => execute(s, { ...step, binding: '{{steps.x}}' }, { ...context(), steps: { x: 'abc' } }, work, 60000, 'config'), 1, 'sha256')
})

test('live_message registers a wait with rendered chat and text and returns the done result', () => {
  const s = state()
  const step = { id: 'tell', type: 'live_message', chat: '{{inputs.chat}}', text: cases.waits.message }
  const ctx = context({ inputs: { chat: cases.waits.chat, name: cases.waits.name } })
  const result = execute(s, step, ctx, work, 60000)
  const row = s.db.prepare('SELECT * FROM waits WHERE key = ?').get(result.key)
  expect(row.kind).toBe('message')
  expect(row.job_id).toBe('job')
  expect(row.chat).toBe('default')
  expect(row.text).toBe('Hello report')
  const delivery = waits.claim(s, cases.waits.chat)
  expect(delivery.text).toBe('Hello report')
  waits.done(s, delivery.id, delivery.lease, { answer: 'read' })
  expect(waits.status(s, result.key)).toMatchObject({ state: 'approved', output: { answer: 'read' } })
})

const fakeOmp = join(work, 'omp')
const fakeCli = join(work, 'agent-cli')
const fakeFail = join(work, 'failing-cli')
const scriptBody = `#!${process.execPath}
console.log(JSON.stringify({
  argv: process.argv.slice(2),
  worker: process.env.OMP_AUTOMATION_WORKER ?? null,
  cwd: process.cwd(),
}))
`
for (const name of [fakeOmp, fakeCli]) writeFileSync(name, scriptBody)
writeFileSync(fakeFail, `#!${process.execPath}\nconsole.error('provider refused')\nprocess.exit(3)\n`)
for (const name of [fakeOmp, fakeCli, fakeFail]) chmodSync(name, 0o755)
const savedPath = process.env.PATH
process.env.PATH = `${work}:${savedPath}`
afterAll(() => { process.env.PATH = savedPath })

test('fresh prompt defaults to the baseline omp argv and worker marker', async () => {
  const spec = cases.prompt.steps[0]
  const ctx = context({ inputs: { who: spec.who } })
  const step = {
    id: 'ask', type: 'prompt', prompt: spec.prompt, model: spec.model, tools: spec.tools,
    approval_mode: spec.approval_mode,
  }
  const result = await execute(state({ data_dir: dataDir }), step, ctx, work, 60000)
  expect(result.output.status).toBe('ok')
  expect(result.output.code).toBe(0)
  expect(result.output.session_id).toMatch(/^[0-9a-f-]{36}$/)
  const payload = JSON.parse(result.output.output)
  expect(payload.argv).toEqual([
    ...spec.flags.map(item => item.replace('{{data_dir}}', dataDir).replace('{{session_id}}', result.output.session_id)),
    '--model', spec.model, '--tools', spec.tools, '--approval-mode', spec.approval_mode,
    spec.prompt.replace('{{inputs.who}}', spec.who),
  ])
  expect(payload.worker).toBe('1')
  expect(payload.cwd).toBe(realpathSync(work))
})

test('prompt_command is configurable and step command overrides it', async () => {
  const spec = cases.prompt.steps[1]
  const s = state({ prompt_command: `${fakeCli} --mode ask` })
  const first = await execute(s, { id: 'ask', type: 'prompt', prompt: spec.prompt }, context(), work, 60000)
  expect(JSON.parse(first.output.output).argv).toEqual([...spec.command_extra, spec.prompt])
  mkdirSync(join(work, 'prompt-cwd'))
  const inCwd = await execute(s, { id: 'ask', type: 'prompt', prompt: spec.prompt, cwd: 'prompt-cwd' }, context(), work, 60000)
  expect(JSON.parse(inCwd.output.output).cwd).toBe(realpathSync(join(work, 'prompt-cwd')))
  const second = await execute(s, { id: 'ask', type: 'prompt', prompt: 'override', command: `${fakeCli} --override` }, context(), work, 60000, 'agent')
  expect(JSON.parse(second.output.output).argv).toEqual(['--override', 'override'])
  const third = await execute(state({ prompt_command: `${fakeCli} --value {{prompt}} --id {{session_id}}` }), { id: 'ask', type: 'prompt', prompt: 'with spaces' }, context(), work, 60000)
  const payload = JSON.parse(third.output.output)
  expect(payload.argv.slice(0, 2)).toEqual(['--value', 'with spaces'])
  expect(payload.argv[2]).toBe('--id')
  expect(payload.argv[3]).toBe(third.output.session_id)
})

test('prompt failures, empty render and live mode agree with waits', async () => {
  const s = state()
  await rejected(() => execute(s, { id: 'ask', type: 'prompt', prompt: '{{steps.none}}', command: `${fakeCli} --x` }, context(), work, 60000), 1, 'rendered empty')
  await rejected(() => execute(s, { id: 'ask', type: 'prompt', prompt: 'hi', command: fakeFail }, context(), work, 60000), 1, 'exited 3')
  const live = { id: 'ask', type: 'prompt', mode: 'live', prompt: 'Hello {{inputs.who}}', session_id: 'ops' }
  const result = execute(s, live, context({ inputs: { who: 'Ada' } }), work, 60000)
  expect(Object.keys(result).sort()).toEqual(['key', 'until'])
  const row = s.db.prepare('SELECT * FROM waits WHERE key = ?').get(result.key)
  expect(row.kind).toBe('message')
  expect(row.chat).toBe('ops')
  expect(row.text).toBe('Hello Ada')
  expect(row.job_id).toBe('job')
  const defaultChat = execute(s, { id: 'ask', type: 'prompt', mode: 'live', prompt: 'Default' }, context(), work, 60000)
  expect(s.db.prepare('SELECT chat FROM waits WHERE key = ?').get(defaultChat.key).chat).toBe('default')
})
