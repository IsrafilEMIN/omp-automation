import { strict as assert } from 'node:assert'
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const cwd = mkdtempSync(join(tmpdir(), 'scheduler-binary-'))
const cmd = [resolve('dist/omp-automation'), '--config', 'settings.json', '--json']
const options = { cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' }, stderr: 'pipe', stdout: 'pipe' }
const file = (name, value) => writeFileSync(join(cwd, name), JSON.stringify(value))
function invoke(...args) {
  const result = Bun.spawnSync([...cmd, ...args], options)
  assert.equal(result.exitCode, 0, result.stderr.toString() + result.stdout.toString())
  return JSON.parse(result.stdout.toString())
}
async function until(fn) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const value = fn()
    if (value) return value
    await Bun.sleep(100)
  }
  throw new Error('service did not produce the expected result')
}
let daemon
try {
  mkdirSync(join(cwd, 'source'))
  file('settings.json', { data_dir: 'state', source_dirs: ['source'], max_parallel: 1 })
  file('source/once.json', {
    id: 'once', name: 'Once', trigger: { type: 'at', at: 'in 1 second' },
    steps: [{ type: 'shell', id: 'say', command: 'printf scheduled' }],
  })
  file('source/inbox.json', {
    id: 'inbox', name: 'Inbox', trigger: { type: 'every', every: '1d' },
    steps: [{ type: 'live_message', id: 'send', chat: 'demo', text: 'open' }],
  })
  daemon = Bun.spawn([...cmd, 'serve'], options)
  const wait = invoke('run', 'inbox')
  assert.equal(wait.state, 'waiting')
  const run = await until(() => invoke('history', 'once').find(r => r.state === 'succeeded'))
  assert.match(JSON.stringify(run.steps), /scheduled/)
  invoke('pause', 'once')
  invoke('resume', 'once')
  assert.equal(invoke('list').find(entry => entry.id === 'once').status, 'done')
  const msg = invoke('message', 'next', 'demo')
  assert.equal(msg.text, 'open')
  invoke('message', 'done', msg.id, msg.lease, '{"received":true}')
  await until(() => invoke('history', 'inbox').some(r => r.state === 'succeeded'))
  assert.equal(invoke('history', 'once').length, 1)
  console.log('No chat runtime: scheduled once with the only slot free during a wait; resumed delivery; no second run.')
  daemon.kill('SIGTERM')
  assert.equal(await daemon.exited, 143)
  daemon = null

  for (const path of ['core.js', 'cli.js', 'spec', 'jobs', 'steps', 'trigger', 'engine', 'waits', 'reports', 'mcp']) {
    cpSync(path, join(cwd, path), { recursive: true })
  }
  cpSync(join(cwd, 'steps/kinds/template.js'), join(cwd, 'steps/kinds/example.js'))
  const generate = Bun.spawnSync([process.execPath, 'steps/generate.js'], options)
  assert.equal(generate.exitCode, 0, generate.stderr.toString())
  file('source/example.json', {
    id: 'extra', name: 'Extra', trigger: { type: 'every', every: '1d' },
    steps: [{ type: 'example', id: 'added', value: 'one-file-step' }],
  })
  const added = Bun.spawnSync([process.execPath, 'cli.js', '--config', 'settings.json', '--json', 'run', 'extra'], options)
  assert.equal(added.exitCode, 0, added.stderr.toString() + added.stdout.toString())
  assert.equal(JSON.parse(added.stdout.toString()).steps[0].output, 'one-file-step')
  console.log('Without omp/: a job used a step from one additional file.')
} finally {
  if (daemon) {
    daemon.kill('SIGTERM')
    const timer = setTimeout(() => daemon.kill('SIGKILL'), 5000)
    await daemon.exited
    clearTimeout(timer)
    process.stderr.write(await new Response(daemon.stderr).text())
  }
  rmSync(cwd, { recursive: true })
}
