#!/usr/bin/env bun
import { randomUUID } from 'node:crypto'
import { configure, fail, open, parse, read, snapshot } from './core.js'
import exits from './spec/exit-codes.json'
import * as jobs from './jobs/index.js'
import * as engine from './engine/index.js'
import * as waits from './waits/index.js'
import * as reports from './reports/index.js'
import * as mcp from './mcp/index.js'
import { next } from './trigger/index.js'
import { execute, validateStep } from './steps/index.js'

const usage = `omp-automation --config FILE [--json] COMMAND
  serve | status | log [--last N] [--run ID] [--follow]
  check FILE | trigger next FILE [--last ISO] [--now ISO] [--end ISO]
  step run FILE [--context JSON] [--timeout MS] | wait status KEY
  list | get ID | create FILE | change ID FILE | delete ID | pause ID | resume ID
  run ID [--inputs JSON] | history [ID] [--limit N]
  templates | install NAME [--values JSON] [--start]
  message send CHAT TEXT [--expires ISO] | message next CHAT | message done ID LEASE RESULT_JSON
  mcp-call SERVER TOOL [--timeout MS] < args.json | mcp-login SERVER
  help exits
FILE can also be inline JSON or - for stdin.`

const args = process.argv.slice(2)
function flag(name) {
  const i = args.indexOf(name)
  if (i < 0) return false
  args.splice(i, 1)
  return true
}
function option(name, fallback) {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  if (args[i + 1] === undefined || args[i + 1].startsWith('--')) fail(name === '--config' ? 78 : 64, `${name} needs a value`)
  return args.splice(i, 2)[1]
}
function number(name, fallback) {
  const value = option(name)
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(+value) || +value < 1) fail(64, `${name} needs a positive integer`)
  return +value
}
function time(name, fallback) {
  const value = option(name)
  if (value === undefined) return fallback
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) fail(78, `invalid ${name} timestamp`)
  return ms
}
function jsonValue(text, label) {
  try { return JSON.parse(text) } catch { fail(78, `${label} needs JSON`) }
}
function document(arg) {
  const text = arg === '-' ? read(0) : arg.trimStart().startsWith('{') ? arg : read(arg)
  return { text, value: parse(text, 'document') }
}
function checked(file) {
  const { text, value } = document(file)
  try { return jobs.check(value) } catch (error) {
    if (error.code !== 78 || /line \d+/.test(error.message)) throw error
    const lines = text.split('\n')
    const words = error.message.split(/[^\w-]+/)
    const step = Array.isArray(value?.steps) && value.steps.find(x => x?.id && words.includes(x.id))
    const row = step && lines.findIndex(l => new RegExp(`["']?id["']?\\s*:\\s*["']?${step.id}(?![\\w-])`).test(l))
    if (row >= 0 && step) fail(78, `line ${row + 1}: ${error.message}`)
    const match = /trigger\.(\w+)|unknown \w+ field ([\w-]+)/.exec(error.message)
    const keys = [match?.[1] || match?.[2], ...words].filter(Boolean)
    for (const key of keys) {
      const field = new RegExp(`(?:^|[\\s,{])["']?${key}["']?\\s*:`)
      const line = lines.findIndex(l => field.test(l))
      if (line !== -1) fail(78, `line ${line + 1}: ${error.message}`)
    }
    fail(78, `line 1: ${error.message}`)
  }
}
const json = flag('--json')
let s, cmd
async function main() {
  const path = option('--config')
  cmd = args.shift()
  const count = (min, max = min) => {
    if (args.length < min || args.length > max) fail(64, `wrong arguments for ${cmd}`)
    return args
  }
  if (cmd === 'help' || cmd === '--help') {
    count(0, 1)
    if (args[0] === 'exits') return json ? exits : Object.entries(exits).map(([n, v]) => `${n} ${v.join(': ')}`).join('\n')
    if (args.length) fail(64, 'use help exits')
    return usage
  }
  const config = configure(path)
  switch (cmd) {
    case 'check': checked(count(1)[0]); return { valid: true }
    case 'trigger': {
      const last = time('--last', null), now = time('--now', Date.now()), end = option('--end')
      const [op, file] = count(2)
      if (op !== 'next') fail(64, 'use trigger next')
      const due = next(document(file).value, last, now, end)
      return due === null ? null : new Date(due).toISOString()
    }
    case 'mcp-call': {
      const timeout = number('--timeout')
      const [server, tool] = count(2)
      const input = jsonValue(read(0).trim() || '{}', 'stdin')
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail(78, 'stdin must be a JSON object')
      return mcp.call(config, server, tool, input, timeout)
    }
    case 'mcp-login': {
      const result = await mcp.login(config, count(1)[0])
      s = open(config)
      return result
    }
  }
  s = cmd === 'status' || cmd === 'log' ? snapshot(config) : open(config)
  switch (cmd) {
    case 'serve': count(0); return engine.serve(s)
    case 'status': {
      count(0)
      const result = reports.status(s)
      if (result.state === 'attention') process.exitCode = 1
      return json ? result : [result.state, ...result.facts.map(f => `${f.name}: ${f.text}`), ...result.messages.map(m => `${m.text}; ${m.do}`)].join('\n')
    }
    case 'log': {
      const options = { last: number('--last'), run: option('--run'), follow: flag('--follow'), json }
      count(0)
      return reports.logs(s, options)
    }
    case 'list': count(0); return jobs.list(s)
    case 'get': {
      const [id] = count(1)
      return jobs.sync(s).find(e => e.job.id === id)?.job ?? fail(78, `unknown job ${id}`)
    }
    case 'create': case 'change': {
      count(cmd === 'create' ? 1 : 2)
      const job = document(args.at(-1)).value
      return jobs.mutate(s, cmd, cmd === 'create' ? job?.id : args[0], job)
    }
    case 'pause': case 'resume': case 'delete': return jobs.mutate(s, cmd, count(1)[0])
    case 'history': {
      const limit = number('--limit', 20)
      return engine.history(s, count(0, 1)[0], limit)
    }
    case 'run': {
      const inputs = jsonValue(option('--inputs', '{}'), '--inputs')
      const result = await engine.run(s, count(1)[0], inputs)
      if (result.state === 'failed') process.exitCode = 1
      return result
    }
    case 'templates': count(0); return jobs.templates(s)
    case 'install': {
      const start = flag('--start'), values = jsonValue(option('--values', '{}'), '--values')
      return jobs.install(s, count(1)[0], values, start)
    }
    case 'step': {
      const timeout = number('--timeout'), context = jsonValue(option('--context', '{}'), '--context')
      const [op, file] = count(2)
      if (op !== 'run') fail(64, 'use step run')
      const step = document(file).value
      validateStep(step)
      const ctx = { steps: {}, inputs: {}, memory: {}, ...context, run: { id: randomUUID(), workflow_id: 'standalone' } }
      return execute(s, step, ctx, process.cwd(), timeout ?? step.timeout_ms ?? 60000)
    }
    case 'wait': {
      const [op, key] = count(2)
      if (op !== 'status') fail(64, 'use wait status')
      const result = waits.status(s, key)
      if (result.state === 'expired') process.exitCode = 124
      if (result.state === 'denied') process.exitCode = 2
      return result
    }
    case 'message': {
      const op = args.shift()
      if (op === 'send') {
        const expires = time('--expires', Date.now() + 300000)
        const [chat, text] = count(2)
        const { key, until } = waits.send(s, chat, text, expires)
        return { id: key, until }
      }
      if (op === 'next') return waits.claim(s, count(1)[0])
      if (op === 'done') {
        const [id, lease, value] = count(3)
        return waits.done(s, id, lease, jsonValue(value, 'result'))
      }
      fail(64, 'use message send, next or done')
    }
    default: fail(64, `unknown command ${cmd ?? ''}`)
  }
}

process.umask(0o077)
try {
  const result = await main()
  if (s && ['run', 'mcp-login', 'create', 'change', 'delete', 'pause', 'resume', 'install', 'step', 'wait', 'list', 'get'].includes(cmd)) await reports.flush(s)
  if (result !== undefined) console.log(!json && typeof result === 'string' ? result : JSON.stringify(result, null, json ? 0 : 2))
} catch (error) {
  const code = Number.isInteger(error.code) && exits[error.code] ? error.code : error.code === 'SQLITE_BUSY' ? 75 : 70
  const [name, action] = exits[code]
  const detail = code === 70 ? `unexpected error in ${cmd || 'startup'}` : error.message.replace(/[\r\n]+/g, ' ')
  if (code === 70 && s && cmd !== 'status' && cmd !== 'log') reports.log(s, 'error', '', 'cli', 'unexpected internal error')
  const message = `omp-automation: ${name}: ${detail}; ${action}`
  if (json) console.log(JSON.stringify({ code, error: message }))
  else console.error(message)
  process.exitCode = code
} finally {
  s?.db.close()
}
