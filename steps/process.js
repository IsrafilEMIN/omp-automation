import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { fail } from '../core.js'
import { render, text } from './data.js'

export function checkCommand(command) {
  if (text(command, 'command').includes('{{')) fail(78, 'command cannot contain inputs or steps templates; pass data in env or stdin')
}

export function truncate(value, limit) {
  return value.length <= limit ? value : value.slice(0, limit) + '\n...[truncated ' + (value.length - limit) + ' chars]'
}

export async function runChild(argv, step, ctx, cwd, timeout, env, input) {
  if (step.cwd !== undefined) {
    const dir = text(render(step.cwd, ctx), 'cwd', 1)
    cwd = dir === '~' || dir.startsWith('~/') ? resolve(homedir(), dir.slice(2)) : resolve(cwd, dir)
  }
  let child
  try {
    child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: 'pipe' })
  } catch (error) {
    fail(1, 'cannot start ' + step.id + ': ' + error.message)
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }, timeout)
  const output = ['', '']
  const code = await new Promise((done, reject) => {
    child.once('error', reject)
    child.once('close', done)
    for (const [i, stream] of [child.stdout, child.stderr].entries()) {
      stream.setEncoding('utf8').on('data', chunk => {
        if (output[i].length < 200000) output[i] += chunk.slice(0, 200000 - output[i].length)
      })
    }
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') reject(error)
    })
    child.stdin.end(input)
  }).catch(error => fail(1, 'cannot run ' + step.id + ': ' + error.message)).finally(() => clearTimeout(timer))
  if (timedOut) fail(124, step.id + ' timed out')
  if (code !== 0) fail(1, step.id + ' exited ' + code + ': ' + truncate((output[1] || output[0]).trim(), 4000))
  return output[0].trim()
}
