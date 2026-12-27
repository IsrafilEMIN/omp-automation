import { test, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import cases from '../spec/cli.json'
import exits from '../spec/exit-codes.json'

const cwd = mkdtempSync(join(tmpdir(), 'scheduler-cli-'))
afterAll(() => rmSync(cwd, { recursive: true }))
for (const [name, text] of Object.entries({
  config: 'data_dir: data', bad: 'surprise: 1',
  past: 'id: old\nname: Old\ntrigger:\n  type: at\n  at: "2000-01-01T00:00:00Z"\nsteps:\n  - {id: first, type: set, value: done}',
  broken: 'id: demo\nname: Demo\ntrigger: {type: every, every: 2h}\nsteps:\n  - {id: prep, type: set, value: hello}\n  - {id: send, type: shell, command: "echo {{steps.prep}}"}',
})) writeFileSync(join(cwd, `${name}.yml`), text)

function cli(args, code = 0) {
  const p = Bun.spawnSync([process.execPath, resolve(import.meta.dir, '../cli.js'), '--json', ...args], {
    cwd, env: { HOME: cwd, PATH: process.env.PATH }, stderr: 'pipe', stdout: 'pipe',
  })
  expect(p.exitCode, p.stderr.toString() + p.stdout.toString()).toBe(code)
  return JSON.parse(p.stdout.toString())
}
const configured = ['--config', 'config.yml']
test('status is local and uses the public format', () => {
  expect(cli([...configured, 'status'])).toMatchObject(cases.status)
  expect(cli(['help', 'exits'])).toEqual(exits)
})
for (const [args, code, detail] of cases.invalid) test(`reject ${args.join(' ')}`, () => {
  const result = cli(args, code)
  expect(result.code).toBe(code)
  expect(result.error).toContain(detail)
})
test('late every stays on its original clock', () => {
  const { trigger, last, now, next } = cases.cadence
  expect(cli([...configured, 'trigger', 'next', JSON.stringify(trigger), '--last', last, '--now', now])).toBe(next)
})
test('leased message is not returned after completion', () => {
  const { chat, text, result, empty } = cases.message
  const message = [...configured, 'message']
  const { id } = cli([...message, 'send', chat, text])
  const delivery = cli([...message, 'next', chat])
  expect(delivery).toMatchObject({ id, text })
  cli([...message, 'done', id, delivery.lease, JSON.stringify(result)])
  cli([...message, 'next', chat], empty)
})
