import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const PROGRAM = 'omp-automation'
const CONFIG_ENV = 'OMP_AUTOMATION_CHAT_CONFIG'
const WORKER_ENV = 'OMP_AUTOMATION_WORKER'
const DEFAULT_CHAT = 'default'
const STATUS_TIMEOUT_MS = 2000
const STATUS_FAILED = 'omp-automation status did not answer'
const POLL_INTERVAL_MS = 1000

function configPath() {
  const value = process.env[CONFIG_ENV]
  return typeof value === 'string' && value.trim() ? value : null
}

function invoke(args, timeoutMs) {
  const config = configPath()
  if (!config) return Promise.reject(new Error(`set ${CONFIG_ENV} to the omp-automation config file`))
  return new Promise((resolve, reject) => {
    let child
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const timer = timeoutMs ? setTimeout(() => {
      timedOut = true
      try { child?.kill('SIGKILL') } catch {}
    }, timeoutMs) : null
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    try {
      child = spawn(PROGRAM, ['--config', config, '--json', ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish(() => reject(error))
      return
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', chunk => { stdout += chunk })
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.on('error', error => finish(() => reject(error)))
    child.on('close', (code, signal) => finish(() => {
      if (timedOut) {
        reject(Object.assign(new Error(`${PROGRAM} timed out after ${timeoutMs}ms`), { timeout: true }))
        return
      }
      let value
      let json = false
      if (stdout.trim()) {
        try {
          value = JSON.parse(stdout)
          json = true
        } catch {}
      }
      resolve({ code, signal, stdout, stderr, value, json })
    }))
  })
}

function cliError(result) {
  const detail = result.value && typeof result.value === 'object' && typeof result.value.error === 'string'
    ? result.value.error
    : result.stderr.trim() || (result.signal ? `${PROGRAM} stopped by ${result.signal}` : `${PROGRAM} exited ${result.code}`)
  return new Error(detail)
}

async function callCli(args) {
  const result = await invoke(args)
  if (result.code !== 0) throw cliError(result)
  if (!result.json) throw new Error(`${PROGRAM} did not return JSON`)
  return result.value
}

function makeToolResult(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: 'text', text }], details: value }
}

function stringValue(value, label) {
  if (typeof value !== 'string' || !value) throw new Error(`${label} must be a non-empty string`)
  return value
}

function objectValue(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value
}

function objectJson(value, label) {
  let parsed = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch (error) {
      throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return JSON.stringify(objectValue(parsed, label))
}

function positiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`)
  }
  return String(value)
}

function readSessionId(ctx) {
  try {
    const id = ctx?.sessionManager?.getSessionId?.()
    if (typeof id === 'string' && id.trim()) return id
  } catch {}
  return randomUUID()
}

function notifyWarning(ctx, text) {
  try { ctx?.ui?.notify?.(text, 'warning') } catch {}
}

async function showStatus(ctx) {
  if (typeof ctx?.ui?.notify !== 'function') return
  try {
    const result = await invoke(['status'], STATUS_TIMEOUT_MS)
    if (result.code === 0 && result.json) return
    if (result.code === 1 && result.json && Array.isArray(result.value?.messages)) {
      const lines = []
      for (const message of result.value.messages) {
        if (!message || typeof message.text !== 'string' || !message.text) {
          notifyWarning(ctx, STATUS_FAILED)
          return
        }
        const action = typeof message.do === 'string' && message.do.trim() ? `; ${message.do}` : ''
        lines.push(`${message.text}${action}`)
      }
      for (const line of lines) notifyWarning(ctx, line)
      return
    }
    notifyWarning(ctx, STATUS_FAILED)
  } catch {
    notifyWarning(ctx, STATUS_FAILED)
  }
}

function isValidMessage(value) {
  if (!value || typeof value !== 'object') return false
  const validId = (typeof value.id === 'string' && value.id.length > 0) || Number.isSafeInteger(value.id)
  return validId && typeof value.lease === 'string' && value.lease.length > 0 && typeof value.text === 'string'
}

function startChatPoller(api, ctx) {
  const sessionId = readSessionId(ctx)
  const chats = sessionId === DEFAULT_CHAT ? [DEFAULT_CHAT] : [DEFAULT_CHAT, sessionId]
  let stopped = false
  let busy = false
  let timer = null
  const poll = async () => {
    if (stopped || busy) return
    busy = true
    try {
      for (const chat of chats) {
        if (stopped) return
        let result
        try {
          result = await invoke(['message', 'next', chat])
        } catch {
          continue
        }
        if (stopped || result.code !== 0 || !result.json) continue
        const message = result.value
        if (!isValidMessage(message)) continue
        try {
          await api.sendUserMessage(message.text)
        } catch {
          continue
        }
        try {
          await invoke(['message', 'done', String(message.id), message.lease, JSON.stringify({ status: 'delivered' })])
        } catch {}
      }
    } catch {} finally {
      busy = false
    }
  }
  try {
    timer = ctx.setInterval(() => { void poll() }, POLL_INTERVAL_MS)
  } catch {}
  void poll()
  return {
    stop() {
      if (stopped) return
      stopped = true
      const handle = timer
      timer = null
      try { ctx.clearTimer?.(handle) } catch {}
    },
  }
}

function registerTools(api) {
  const z = api.zod
  const define = (name, label, description, parameters, handler) => {
    api.registerTool({
      name,
      label,
      loadMode: 'essential',
      description,
      parameters,
      async execute(_id, params) {
        try {
          return makeToolResult(await handler(params || {}))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return { content: [{ type: 'text', text: `error: ${message}` }], details: { error: message } }
        }
      },
    })
  }

  define(
    'automation_list',
    'Automation List',
    'List scheduled jobs with trigger, pause state, and next due time.',
    z.object({}),
    () => callCli(['list']),
  )
  define(
    'automation_get',
    'Automation Get',
    'Show one job definition, its runtime state, and recent runs.',
    z.object({ id: z.string() }),
    params => callCli(['get', stringValue(params.id, 'id')]),
  )
  define(
    'automation_create',
    'Automation Create',
    'Create a versioned agent job from JSON. Trigger types: at, every, cron, relative. Step types: shell, mcp, template, digest, assert, approval, prompt, set, extract, live_message.',
    z.object({ workflow: z.string() }),
    params => callCli(['create', objectJson(params.workflow, 'workflow')]),
  )
  define(
    'automation_update',
    'Automation Update',
    'Replace an agent job definition with a new version. Pass the complete job JSON; the id must match.',
    z.object({ id: z.string(), workflow: z.string() }),
    params => callCli(['change', stringValue(params.id, 'id'), objectJson(params.workflow, 'workflow')]),
  )
  define(
    'automation_pause',
    'Automation Pause',
    'Pause a job so it stops scheduling new runs.',
    z.object({ id: z.string() }),
    params => callCli(['pause', stringValue(params.id, 'id')]),
  )
  define(
    'automation_resume',
    'Automation Resume',
    'Resume a paused job and schedule its next future run.',
    z.object({ id: z.string() }),
    params => callCli(['resume', stringValue(params.id, 'id')]),
  )
  define(
    'automation_delete',
    'Automation Delete',
    'Delete an agent job definition. Its run history remains.',
    z.object({ id: z.string() }),
    params => callCli(['delete', stringValue(params.id, 'id')]),
  )
  define(
    'automation_run',
    'Automation Run',
    'Run a job immediately with optional declared inputs.',
    z.object({ id: z.string(), inputs: z.record(z.string(), z.unknown()).optional() }),
    params => {
      const args = ['run', stringValue(params.id, 'id')]
      if (params.inputs !== undefined) args.push('--inputs', JSON.stringify(objectValue(params.inputs, 'inputs')))
      return callCli(args)
    },
  )
  define(
    'automation_history',
    'Automation History',
    'Show recent run history and step results for one job, or all jobs when id is omitted.',
    z.object({ id: z.string().optional(), limit: z.number().optional() }),
    params => {
      const args = ['history']
      if (params.id !== undefined) args.push(stringValue(params.id, 'id'))
      if (params.limit !== undefined) args.push('--limit', positiveInt(params.limit, 'limit'))
      return callCli(args)
    },
  )
  define(
    'automation_templates',
    'Automation Templates',
    'List job templates available in the configured source directories.',
    z.object({}),
    () => callCli(['templates']),
  )
  define(
    'automation_install_template',
    'Automation Install Template',
    'Install a template into the agent jobs directory. Installed paused by default; pass start=true to activate. Config is a JSON-encoded object for template values.',
    z.object({ name: z.string(), config: z.string().optional(), start: z.boolean().optional() }),
    params => {
      const args = ['install', stringValue(params.name, 'name'), '--values', params.config === undefined ? '{}' : objectJson(params.config, 'config')]
      if (params.start) args.push('--start')
      return callCli(args)
    },
  )
}

export default function automationExtension(api) {
  if (process.env[WORKER_ENV] === '1') return
  let activeChat = null
  registerTools(api)

  api.on('session_start', async (_event, ctx) => {
    if (process.env[WORKER_ENV] === '1') return
    activeChat?.stop()
    activeChat = ctx?.mode === 'tui' ? startChatPoller(api, ctx) : null
    await showStatus(ctx)
  })

  api.on('session_shutdown', () => {
    activeChat?.stop()
    activeChat = null
  })
}
