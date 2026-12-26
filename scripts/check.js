import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { strict as assert } from 'node:assert'

const cwd = mkdtempSync(join(tmpdir(), 'automation-example-'))
const summary = { planned: 1, passed: 0, failed: 0 }
try {
  const tests = Bun.spawnSync([process.execPath, 'test'], { stderr: 'pipe', stdout: 'inherit', env: { ...process.env, NO_COLOR: '1' } })
  const output = tests.stderr.toString()
  process.stderr.write(output)
  const passed = Number(output.match(/\b(\d+) pass\b/)?.[1])
  const failed = Number(output.match(/\b(\d+) fail\b/)?.[1])
  assert(passed > 0 && Number.isFinite(failed), 'missing Bun test counts')
  summary.planned += passed + failed
  summary.passed = passed
  assert.equal(tests.exitCode, 0)
  cpSync('example-config.yml', join(cwd, 'example-config.yml'))
  cpSync('examples', join(cwd, 'examples'), { recursive: true })
  const cli = process.argv[2] ? [resolve(process.argv[2])] : [process.execPath, resolve('cli.js')]
  const result = Bun.spawnSync([...cli, '--config', 'example-config.yml', '--json', 'run', 'hello'], {
    cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' }, stdout: 'pipe', stderr: 'pipe',
  })
  assert.equal(result.exitCode, 0, result.stdout.toString() + result.stderr.toString())
  assert.match(result.stdout.toString(), /hello from the scheduler/)
  summary.passed++
} finally {
  rmSync(cwd, { recursive: true })
  summary.failed = summary.planned - summary.passed
  const json = JSON.stringify(summary)
  if (process.env.MAC_CI_RESULT) await Bun.write(process.env.MAC_CI_RESULT, json)
  console.log(json)
}
