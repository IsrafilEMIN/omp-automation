import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fail } from '../../core.js'
import { duration, render, text } from '../data.js'
import { runChild, truncate } from '../process.js'
import * as waits from '../../waits/index.js'

export const keys = ['prompt', 'mode', 'model', 'tools', 'approval_mode', 'session_id', 'command', 'expires_ms', 'cwd']
export const timeout = 900000
const modes = new Set(['fresh', 'live'])

export function validate(step) {
  text(step.prompt, 'prompt')
  if (step.mode !== undefined && !modes.has(step.mode)) fail(78, 'prompt mode must be fresh or live')
  for (const key of ['model', 'tools', 'approval_mode', 'session_id', 'cwd']) {
    if (step[key] !== undefined && typeof step[key] !== 'string') fail(78, 'prompt ' + key + ' must be text')
  }
  duration(step.expires_ms, 'prompt expires_ms')
  if (step.command !== undefined) {
    if (typeof step.command !== 'string' || !step.command.trim()) fail(78, 'prompt command must not be empty')
    if (step.command.includes('{{')) fail(78, 'prompt command cannot contain templates')
    if (step.mode === 'live') fail(78, 'live prompt cannot contain a command')
  }
}

function splitCommand(value) {
  if (!value.trim()) fail(78, 'prompt command must not be empty')
  let words
  try { words = JSON.parse(value) } catch {}
  if (!Array.isArray(words)) words = value.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(word => word.replace(/^(['"])(.*)\1$/, '$2'))
  if (!Array.isArray(words) || !words.length || words.some(word => typeof word !== 'string' || !word)) fail(78, 'prompt command must be a command')
  return words
}

function argumentList(s, step, ctx, configured, message, id, limit) {
  const words = splitCommand(configured)
  const isOmp = words[0] === 'omp' || words[0].endsWith('/omp')
  const hasPrompt = words.some(word => word.includes('{{prompt}}'))
  const expanded = words.map(word => word.replaceAll('{{prompt}}', message).replaceAll('{{session_id}}', id))
  if (!isOmp) {
    if (!hasPrompt) expanded.push(message)
    return expanded
  }
  const user = expanded.slice(1)
  const has = flag => user.includes(flag)
  const argv = [expanded[0]]
  if (!has('-p')) argv.push('-p')
  if (!has('--no-title')) argv.push('--no-title')
  if (!has('--session-dir')) argv.push('--session-dir', join(s.config.data_dir, 'sessions'))
  if (!has('--session-id')) argv.push('--session-id', id)
  if (!has('--max-time')) argv.push('--max-time', String(Math.max(1, Math.ceil(limit / 1000))))
  argv.push(...user)
  for (const [key, flag] of [['model', '--model'], ['tools', '--tools'], ['approval_mode', '--approval-mode']]) {
    if (step[key] !== undefined) argv.push(flag, String(render(step[key], ctx)))
  }
  if (!hasPrompt) argv.push(message)
  return argv
}

function runLive(s, step, ctx) {
  const message = render(step.prompt, ctx)
  if (typeof message !== 'string' || !message.trim()) fail(1, 'prompt step rendered empty')
  const until = new Date(Date.now() + (step.expires_ms ?? 300000)).toISOString()
  const chat = render(step.session_id ?? 'default', ctx)
  if (typeof chat !== 'string' || !chat.trim()) fail(1, 'prompt chat rendered empty')
  return waits.send(s, chat, message, until, ctx.run.workflow_id)
}

async function runFresh(s, step, ctx, cwd, limit) {
  const message = render(step.prompt, ctx)
  if (typeof message !== 'string' || !message.trim()) fail(1, 'prompt step rendered empty')
  const command = step.command ?? s.config.prompt_command ?? 'omp'
  const id = randomUUID()
  const argv = argumentList(s, step, ctx, command, message, id, limit)
  const env = { ...process.env, OMP_AUTOMATION_WORKER: '1' }
  const stdout = await runChild(argv, step, ctx, cwd, limit, env, undefined)
  return { output: { status: 'ok', code: 0, session_id: id, output: truncate(stdout, 16000) } }
}

export function run(s, step, ctx, cwd, limit) {
  return step.mode === 'live' ? runLive(s, step, ctx) : runFresh(s, step, ctx, cwd, limit)
}
