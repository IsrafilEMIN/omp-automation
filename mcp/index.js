import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const PROTOCOL = '2025-06-18'
const CLIENT = { name: 'omp-automation', version: '1.0' }
const USER_AGENT = 'omp-automation/1.0'
const DEFAULT_TIMEOUT = 30000
const DEFAULT_LOGIN_TIMEOUT = 300000
const REFRESH_SKEW = 30000
const LOCAL_V4 = ['127', '0', '0', '1'].join('.')
const OAUTH_FIELDS = [
  'authorization_url', 'authorizationUrl', 'authorize_url', 'authorizeUrl',
  'token_url', 'tokenUrl', 'registration_url', 'registrationUrl', 'registration_endpoint',
  'client_id', 'clientId', 'client_secret', 'clientSecret', 'resource', 'scope', 'scopes',
  'redirect_uri', 'redirectUri', 'callback_port', 'callbackPort', 'timeout_ms', 'timeoutMs',
  'open_browser', 'openBrowser',
]
const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g
const BARE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const RETRY = Symbol('retry')

function fail(code, detail) {
  throw Object.assign(new Error(detail), { code })
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function timeoutError(tc) {
  return Object.assign(new Error(`${tc.label} timed out`), { code: tc.timeoutCode })
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function waitDeadline(promise, tc) {
  const ms = tc.deadline - Date.now()
  if (ms <= 0) return Promise.reject(timeoutError(tc))
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError(tc)), ms) })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function exitWithin(proc, ms) {
  return new Promise(resolve => {
    let done = false
    const timer = setTimeout(() => {
      if (!done) { done = true; resolve(null) }
    }, ms)
    Promise.resolve(proc.exited).then(code => {
      if (!done) { done = true; clearTimeout(timer); resolve(code) }
    }, () => {
      if (!done) { done = true; clearTimeout(timer); resolve(null) }
    })
  })
}

function clip(text, length = 300) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, length)
}

function pathOf(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  return resolve(value.replace(/^~(?=\/|$)/, homedir()))
}

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value) return value
  return ''
}

function numberOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return null
}

function expandVars(value) {
  if (typeof value !== 'string' || !value.includes('${')) return value
  let text = value
  for (let depth = 0; depth < 10; depth++) {
    const next = text.replace(ENV_RE, (match, name, fallback) => {
      const found = process.env[name]
      if (found !== undefined && found !== '') return found
      if (fallback !== undefined) return fallback
      return match
    })
    if (next === text) break
    text = next
  }
  return text
}

function loadMcpConfig(config) {
  const path = pathOf(config?.mcp_config)
  if (!path) fail(78, 'mcp_config is not set')
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') fail(78, `mcp_config does not exist: ${path}`)
    fail(78, `cannot read mcp_config ${path}: ${error.message}`)
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    fail(78, `cannot read MCP config ${path}: ${error.message}`)
  }
  if (!isObject(data)) fail(78, `MCP config ${path} must be a JSON object`)
  let servers = data.mcpServers
  if (!isObject(servers) && isObject(data.mcp)) servers = data.mcp.servers
  if (!isObject(servers)) fail(78, `MCP config ${path} must contain mcpServers or mcp.servers`)
  const disabled = new Set([
    ...(Array.isArray(data.disabledServers) ? data.disabledServers : []),
    ...(Array.isArray(data.mcp?.disabledServers) ? data.mcp.disabledServers : []),
  ])
  return { path, servers, disabled }
}

function getServer(config, name) {
  if (typeof name !== 'string' || !name) fail(78, 'MCP server name is required')
  const loaded = loadMcpConfig(config)
  if (loaded.disabled.has(name)) fail(78, `MCP server "${name}" is disabled`)
  if (!Object.hasOwn(loaded.servers, name)) fail(78, `MCP server "${name}" is not configured in ${loaded.path}`)
  const server = loaded.servers[name]
  if (!isObject(server)) fail(78, `MCP server "${name}" must be an object in ${loaded.path}`)
  if (server.enabled === false) fail(78, `MCP server "${name}" is disabled`)
  return { loaded, server }
}

function transportOf(server, name) {
  let kind = server.type
  if (kind === undefined || kind === null) kind = server.command ? 'stdio' : server.url ? 'http' : 'stdio'
  kind = String(kind).toLowerCase()
  if (kind === 'stdio' || kind === 'local') return 'stdio'
  if (['http', 'remote', 'sse', 'streamable-http', 'streamable_http'].includes(kind)) return 'http'
  fail(78, `unsupported MCP transport "${kind}" for server "${name}"`)
}

function splitCommand(text) {
  const out = []
  let current = ''
  let quote = null
  let token = false
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]
    if (quote) {
      if (ch === quote) { quote = null; continue }
      if (quote === '"' && ch === '\\' && index + 1 < text.length) {
        const next = text[++index]
        if (next === '"' || next === '\\') current += next
        else current += '\\' + next
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; token = true; continue }
    if (ch === '\\' && index + 1 < text.length) { current += text[++index]; token = true; continue }
    if (/\s/.test(ch)) {
      if (token) { out.push(current); current = ''; token = false }
      continue
    }
    current += ch
    token = true
  }
  if (quote) fail(78, 'MCP stdio command has an unclosed quote')
  if (token) out.push(current)
  return out
}

function projectCwd(config) {
  const dataDir = pathOf(config?.data_dir)
  if (dataDir) {
    const project = join(dataDir, 'project')
    if (existsSync(project)) return project
    if (existsSync(dataDir)) return dataDir
  }
  return process.cwd()
}

function dataCwd(config) {
  const dataDir = pathOf(config?.data_dir)
  return dataDir && existsSync(dataDir) ? dataDir : process.cwd()
}

function resolveDynamic(value, cwd, remainingMs, tc) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return String(value)
  if (value.startsWith('!')) {
    const timeout = Math.min(10000, Math.max(1, Math.floor(remainingMs)))
    const result = spawnSync('/bin/bash', ['-c', value.slice(1)], {
      cwd: cwd && existsSync(cwd) ? cwd : undefined,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL',
    })
    if (!result.error && result.status === 0) {
      const out = String(result.stdout || '').trim()
      if (out) return expandVars(out)
    }
    return null
  }
  if (BARE_NAME.test(value)) {
    const found = process.env[value]
    if (found) return found
  }
  return expandVars(value)
}

function resolveCwd(config, server, serverName, tc) {
  if (server.cwd === undefined || server.cwd === null || server.cwd === '') return projectCwd(config)
  if (typeof server.cwd !== 'string') fail(78, `MCP server "${serverName}" cwd must be a string`)
  const expanded = expandVars(server.cwd).replace(/^~(?=\/|$)/, homedir())
  return isAbsolute(expanded) ? expanded : resolve(dataCwd(config), expanded)
}

function commandOf(server, serverName) {
  const raw = server.command
  let argv
  if (Array.isArray(raw)) argv = raw.map(item => expandVars(String(item)))
  else if (typeof raw === 'string') {
    if (!raw.trim()) fail(78, `stdio MCP server "${serverName}" needs command`)
    argv = splitCommand(expandVars(raw))
  } else if (raw === undefined || raw === null || raw === '') fail(78, `stdio MCP server "${serverName}" needs command`)
  else fail(78, `stdio MCP server "${serverName}" command must be a string or array`)
  if (!argv.length || !argv[0]) fail(78, `stdio MCP server "${serverName}" needs command`)
  const extra = server.args
  if (Array.isArray(extra)) for (const item of extra) argv.push(expandVars(String(item)))
  else if (typeof extra === 'string') { if (extra) argv.push(expandVars(extra)) }
  else if (extra !== undefined && extra !== null) fail(78, `stdio MCP server "${serverName}" args must be a string or array`)
  return argv
}

function resolveEnv(config, server, serverName, tc) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) if (typeof value === 'string') env[key] = value
  let raw = null
  if (server.env !== undefined && server.env !== null) {
    if (!isObject(server.env)) fail(78, `MCP server "${serverName}" env must be an object`)
    raw = server.env
  } else if (server.environment !== undefined && server.environment !== null) {
    if (!isObject(server.environment)) fail(78, `MCP server "${serverName}" environment must be an object`)
    raw = server.environment
  }
  if (!raw) return env
  const cwd = projectCwd(config)
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) { delete env[key]; continue }
    if (typeof value === 'object') fail(78, `MCP server "${serverName}" env.${key} must be a string`)
    const remaining = tc.deadline - Date.now()
    if (remaining <= 0) throw timeoutError(tc)
    const resolved = resolveDynamic(String(value), cwd, remaining, tc)
    if (resolved === null) delete env[key]
    else env[key] = String(resolved)
  }
  return env
}

function resolveHeaders(config, server, serverName, tc) {
  const raw = server.headers
  if (raw === undefined || raw === null) return {}
  if (!isObject(raw)) fail(78, `MCP server "${serverName}" headers must be an object`)
  const headers = {}
  const cwd = projectCwd(config)
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) fail(78, `MCP server "${serverName}" has an invalid header name`)
    if (value === null || value === undefined) continue
    if (typeof value === 'object') fail(78, `MCP server "${serverName}" header ${key} must be a string`)
    const remaining = tc.deadline - Date.now()
    if (remaining <= 0) throw timeoutError(tc)
    const resolved = resolveDynamic(String(value), cwd, remaining, tc)
    if (resolved === null) continue
    const text = String(resolved)
    if (/[\r\n\0]/.test(text)) fail(78, `MCP server "${serverName}" header ${key} contains a line break`)
    headers[key] = text
  }
  return headers
}

function serverTimeout(server, fallback) {
  const value = server.timeout
  if (value === undefined || value === null || value === 0) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(78, 'MCP server timeout must be positive milliseconds')
  return Math.max(1, Math.floor(value))
}

function callTimeout(server, timeoutMs) {
  if (timeoutMs !== undefined && timeoutMs !== null) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) fail(78, 'timeout must be positive milliseconds')
    return Math.max(1, Math.floor(timeoutMs))
  }
  return serverTimeout(server, DEFAULT_TIMEOUT)
}

function rpcErrorMessage(error) {
  if (isObject(error)) return typeof error.message === 'string' && error.message ? error.message : JSON.stringify(error)
  return String(error)
}

function parseMcpValue(value) {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed) return ''
  try { return JSON.parse(trimmed) } catch {}
  const firstCurly = trimmed.indexOf('{')
  const firstSquare = trimmed.indexOf('[')
  const candidates = [firstCurly, firstSquare].filter(index => index >= 0)
  if (!candidates.length) return trimmed
  const first = Math.min(...candidates)
  try { return JSON.parse(trimmed.slice(first)) } catch {}
  const last = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'))
  if (last > first) {
    try { return JSON.parse(trimmed.slice(first, last + 1)) } catch {}
  }
  return trimmed
}

function stringifyError(value) {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return String(value) }
}

function unwrapResult(result) {
  if (!isObject(result)) return result
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    if (result.isError) fail(1, stringifyError(result.structuredContent))
    return result.structuredContent
  }
  if (Array.isArray(result.content)) {
    const texts = []
    for (const item of result.content) {
      if (isObject(item) && item.type === 'text') texts.push(String(item.text ?? ''))
    }
    if (texts.length) {
      const text = texts.join('\n')
      if (result.isError) fail(1, text || 'MCP tool returned an error')
      return text
    }
  }
  if (result.isError) fail(1, stringifyError(result))
  return result
}

function isResponseMessage(message, wantedId) {
  if (!isObject(message)) return false
  const hasResult = Object.hasOwn(message, 'result')
  const hasError = Object.hasOwn(message, 'error') && message.error !== undefined && message.error !== null
  if (!hasResult && !hasError) return false
  if (wantedId !== undefined && message.id !== undefined && message.id !== wantedId) return false
  return true
}

function selectJsonMessage(parsed, wantedId) {
  if (Array.isArray(parsed)) return parsed.find(message => isResponseMessage(message, wantedId))
  return isResponseMessage(parsed, wantedId) ? parsed : undefined
}

async function readSseResponse(res, wantedId, tc) {
  if (!res.body) return undefined
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []
  let match
  let last

  const accept = raw => {
    const text = raw.trim()
    if (!text || text === '[DONE]') return
    let parsed
    try { parsed = JSON.parse(text) } catch { return }
    const items = Array.isArray(parsed) ? parsed : [parsed]
    for (const item of items) {
      if (!isResponseMessage(item, wantedId)) continue
      last = item
      match = item
      return
    }
  }
  const flush = () => {
    if (!dataLines.length) return
    const raw = dataLines.join('\n')
    dataLines = []
    accept(raw)
  }
  const line = raw => {
    if (raw === '') flush()
    else if (raw.startsWith('data:')) dataLines.push(raw.slice(5).replace(/^ /, ''))
  }

  try {
    while (match === undefined) {
      const { done, value } = await waitDeadline(reader.read(), tc)
      if (done) {
        if (value) buffer += decoder.decode(value, { stream: true })
        buffer += decoder.decode()
        for (const raw of buffer.split(/\r?\n/)) line(raw)
        flush()
        break
      }
      buffer += decoder.decode(value, { stream: true })
      while (match === undefined) {
        const newline = /\r?\n/.exec(buffer)
        if (!newline) break
        const raw = buffer.slice(0, newline.index)
        buffer = buffer.slice(newline.index + newline[0].length)
        line(raw)
      }
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
  return match !== undefined ? match : last
}

function isLoopbackHost(host) {
  return host === LOCAL_V4 || host === '::1' || host === '[::1]' || host === 'localhost'
}

function httpUrl(raw, label) {
  let url
  try { url = new URL(String(raw)) } catch { fail(78, `${label} must be a valid URL`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(78, `${label} must use http or https`)
  return url
}

function secureUrl(raw, label) {
  const url = httpUrl(raw, label)
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) fail(78, `${label} must use https unless it is a loopback address`)
  return url
}

function isSecureUrl(raw) {
  try {
    const url = new URL(String(raw))
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))
  } catch { return false }
}

function setHeader(headers, name, value) {
  for (const key of Object.keys(headers)) if (key.toLowerCase() === name.toLowerCase()) delete headers[key]
  headers[name] = value
}

function hasHeader(headers, name) {
  return Object.keys(headers).some(key => key.toLowerCase() === name.toLowerCase())
}

async function httpExchange(url, init, tc, requestLabel, onResponse) {
  const remaining = tc.deadline - Date.now()
  if (remaining <= 0) throw timeoutError(tc)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), remaining)
  let failed = true
  try {
    let res
    try {
      res = await waitDeadline(fetch(url, { ...init, signal: controller.signal, redirect: 'error' }), tc)
    } catch (error) {
      if (error?.code === tc.timeoutCode) throw error
      if (controller.signal.aborted || error?.name === 'AbortError') throw timeoutError(tc)
      fail(69, `${requestLabel} failed: ${error?.message || error}`)
    }
    try {
      const output = await onResponse(res)
      failed = false
      return output
    } catch (error) {
      if (error?.code === tc.timeoutCode) throw error
      if (controller.signal.aborted || error?.name === 'AbortError') throw timeoutError(tc)
      throw error
    }
  } finally {
    clearTimeout(timer)
    if (failed) {
      try { controller.abort() } catch {}
    }
  }
}

async function readResponseText(res, tc, requestLabel) {
  try {
    return await waitDeadline(res.text(), tc)
  } catch (error) {
    if (error?.code === tc.timeoutCode) throw error
    if (error?.name === 'AbortError') throw timeoutError(tc)
    fail(69, `${requestLabel} returned an unreadable response: ${error?.message || error}`)
  }
}

function oauthConfig(server) {
  const sources = []
  if (isObject(server.oauth)) sources.push(server.oauth)
  if (isObject(server.auth)) sources.push(server.auth)
  sources.push(server)
  const get = (...names) => {
    for (const source of sources) {
      for (const name of names) {
        if (source[name] !== undefined && source[name] !== null) return source[name]
      }
    }
    return undefined
  }
  const str = (...names) => {
    const value = get(...names)
    return typeof value === 'string' && value ? expandVars(value) : ''
  }
  const scopes = get('scope', 'scopes')
  const scope = Array.isArray(scopes)
    ? scopes.filter(item => typeof item === 'string' && item).map(item => expandVars(item)).join(' ')
    : typeof scopes === 'string' ? expandVars(scopes) : ''
  const openBrowser = get('open_browser', 'openBrowser')
  const timeout = numberOrNull(get('timeout_ms', 'timeoutMs'))
  const callbackPort = numberOrNull(get('callback_port', 'callbackPort'))
  return {
    authorizationUrl: str('authorization_url', 'authorizationUrl', 'authorize_url', 'authorizeUrl'),
    tokenUrl: str('token_url', 'tokenUrl'),
    registrationUrl: str('registration_url', 'registrationUrl', 'registration_endpoint'),
    resource: str('resource'),
    clientId: str('client_id', 'clientId'),
    clientSecret: str('client_secret', 'clientSecret'),
    scope,
    redirectUri: str('redirect_uri', 'redirectUri'),
    openBrowser: typeof openBrowser === 'boolean' ? openBrowser : null,
    timeoutMs: timeout !== null && timeout > 0 ? Math.floor(timeout) : DEFAULT_LOGIN_TIMEOUT,
    callbackPort: callbackPort !== null && Number.isInteger(callbackPort) && callbackPort >= 0 && callbackPort <= 65535 ? callbackPort : null,
  }
}

function hasOAuthFields(source) {
  return OAUTH_FIELDS.some(key => source[key] !== undefined && source[key] !== null)
}

function isOAuthMarked(server) {
  if (server.oauth === true || isObject(server.oauth)) return true
  if (server.oauth === false) return false
  if (typeof server.auth === 'string' && server.auth.toLowerCase() === 'oauth') return true
  if (isObject(server.auth)) {
    const kind = server.auth.type ?? server.auth.kind ?? server.auth.method
    if (typeof kind === 'string' && kind.toLowerCase() === 'oauth') return true
    if (hasOAuthFields(server.auth)) return true
  }
  return hasOAuthFields(server)
}

function authPathOf(config) {
  return pathOf(config?.mcp_auth_file)
}

function readAuthFile(config, strict) {
  const path = authPathOf(config)
  if (!path) return { path: null, data: { format: 1, servers: {} } }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { path, data: { format: 1, servers: {} } }
    if (strict) fail(78, `cannot read mcp_auth_file ${path}: ${error.message}`)
    throw error
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    if (strict) fail(78, `cannot read mcp_auth_file ${path}: ${error.message}`)
    throw error
  }
  if (!isObject(data)) {
    if (strict) fail(78, `mcp_auth_file ${path} must be a JSON object`)
    throw new Error('invalid auth file')
  }
  if (Object.hasOwn(data, 'servers') && !isObject(data.servers)) {
    if (strict) fail(78, `mcp_auth_file ${path} must have a servers object`)
    throw new Error('invalid auth file')
  }
  if (isObject(data.servers)) return { path, data: { format: 1, ...data, servers: data.servers } }
  const servers = {}
  for (const [name, value] of Object.entries(data)) {
    if (name !== 'format' && isObject(value)) servers[name] = value
  }
  return { path, data: { format: 1, servers } }
}

function normalizeEntry(entry) {
  return {
    url: firstString(entry.url, entry.server_url, entry.serverUrl),
    access: firstString(entry.access_token, entry.access, entry.accessToken),
    refresh: firstString(entry.refresh_token, entry.refresh, entry.refreshToken),
    expiresAt: numberOrNull(entry.expires_at ?? entry.expiresAt ?? entry.expires),
    refreshExpiresAt: numberOrNull(entry.refresh_expires_at ?? entry.refreshExpiresAt ?? entry.refreshExpires),
    tokenUrl: firstString(entry.token_url, entry.tokenUrl),
    clientId: firstString(entry.client_id, entry.clientId),
    clientSecret: firstString(entry.client_secret, entry.clientSecret),
    resource: firstString(entry.resource),
    scope: firstString(entry.scope),
  }
}

function selectEntry(servers, name, serverUrl) {
  const entry = servers[name]
  if (isObject(entry)) {
    const norm = normalizeEntry(entry)
    if (norm.url && serverUrl && norm.url !== serverUrl) return null
    return entry
  }
  if (!serverUrl) return null
  for (const value of Object.values(servers)) {
    if (isObject(value) && normalizeEntry(value).url === serverUrl) return value
  }
  return null
}

function writeAuthFile(path, data) {
  let text
  try {
    text = JSON.stringify(data, null, 2) + '\n'
  } catch (error) {
    fail(78, `cannot serialize mcp_auth_file ${path}: ${error.message}`)
  }
  const dir = dirname(path)
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(temp, text, { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, path)
    chmodSync(path, 0o600)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    fail(78, `cannot write mcp_auth_file ${path}: ${error.message}`)
  }
}

async function withAuthLock(authPath, tc, fn) {
  try {
    mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 })
  } catch (error) {
    fail(78, `cannot prepare mcp_auth_file directory ${dirname(authPath)}: ${error.message}`)
  }
  const lockPath = `${authPath}.lock`
  let fd
  while (fd === undefined) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') fail(78, `cannot lock mcp_auth_file ${authPath}: ${error.message}`)
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 60000) { try { unlinkSync(lockPath) } catch {} ; continue }
      } catch {}
      if (Date.now() >= tc.deadline) throw timeoutError(tc)
      await sleep(25)
    }
  }
  try {
    return await fn()
  } finally {
    try { closeSync(fd) } catch {}
    try { unlinkSync(lockPath) } catch {}
  }
}

function oauthHttpError(status, text) {
  let detail = ''
  try {
    const data = JSON.parse(text)
    if (isObject(data)) {
      const parts = [data.error, data.error_description].filter(item => typeof item === 'string' && item)
      if (parts.length) detail = parts.join(': ')
    }
  } catch {}
  if (!detail) detail = clip(text, 300)
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`
}

function mergeTokenResponse(baseEntry, norm, payload, context) {
  if (!isObject(payload) || typeof payload.access_token !== 'string' || !payload.access_token) {
    fail(69, `OAuth token endpoint for MCP server "${context.serverName}" returned no access_token`)
  }
  const now = Date.now()
  const expiresIn = numberOrNull(payload.expires_in)
  const expiresAt = now + (expiresIn !== null && expiresIn >= 0 ? expiresIn * 1000 : 3600_000)
  const updated = {
    ...baseEntry,
    url: norm.url || context.serverUrl,
    token_url: context.tokenUrl,
    access_token: payload.access_token,
    expires_at: expiresAt,
    obtained_at: now,
  }
  const clientId = norm.clientId || context.oauth.clientId
  if (clientId) updated.client_id = clientId
  else delete updated.client_id
  const clientSecret = norm.clientSecret || context.oauth.clientSecret
  if (clientSecret) updated.client_secret = clientSecret
  else delete updated.client_secret
  const resource = norm.resource || context.oauth.resource || context.serverUrl
  if (resource) updated.resource = resource
  else delete updated.resource
  const returnedRefresh = typeof payload.refresh_token === 'string' && payload.refresh_token ? payload.refresh_token : ''
  const refresh = returnedRefresh || context.defaultRefresh || norm.refresh || ''
  if (refresh) updated.refresh_token = refresh
  else delete updated.refresh_token
  const scope = (typeof payload.scope === 'string' && payload.scope) || norm.scope || context.oauth.scope || ''
  if (scope) updated.scope = scope
  else delete updated.scope
  const refreshExpiresIn = numberOrNull(payload.refresh_expires_in)
  if (refreshExpiresIn !== null && refreshExpiresIn >= 0) updated.refresh_expires_at = now + refreshExpiresIn * 1000
  else if (returnedRefresh || !norm.refresh) delete updated.refresh_expires_at
  delete updated.access
  delete updated.accessToken
  delete updated.refresh
  delete updated.refreshToken
  delete updated.expires
  delete updated.expiresAt
  delete updated.tokenUrl
  delete updated.clientId
  delete updated.clientSecret
  delete updated.refreshExpiresAt
  delete updated.refreshExpires
  return updated
}

function requestLabel(serverName, kind) {
  return kind === 'metadata' ? `OAuth metadata request for MCP server "${serverName}"`
    : kind === 'register' ? `OAuth client registration for MCP server "${serverName}"`
    : kind === 'token' ? `OAuth token request for MCP server "${serverName}"`
    : `MCP HTTP request to server "${serverName}"`
}

async function postFormToken(tokenUrl, form, serverName, tc, label) {
  const url = secureUrl(tokenUrl, `OAuth token endpoint for MCP server "${serverName}"`)
  return await httpExchange(url.href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': USER_AGENT },
    body: new URLSearchParams(form).toString(),
  }, tc, requestLabel(serverName, 'token'), async res => {
    const text = await readResponseText(res, tc, requestLabel(serverName, 'token'))
    if (!res.ok) {
      const detail = oauthHttpError(res.status, text)
      const hint = res.status === 400 || res.status === 401 || res.status === 403 ? `; run mcp-login ${serverName}` : ''
      fail(69, `OAuth token endpoint for MCP server "${serverName}" returned ${detail}${hint}`)
    }
    try { return JSON.parse(text) } catch { fail(69, `OAuth token endpoint for MCP server "${serverName}" returned invalid JSON`) }
  })
}

async function requestRefreshToken(tokenUrl, norm, serverName, tc, oauth, serverUrl) {
  const form = {
    grant_type: 'refresh_token',
    refresh_token: norm.refresh,
  }
  const clientId = norm.clientId || oauth.clientId
  const clientSecret = norm.clientSecret || oauth.clientSecret
  if (clientId) form.client_id = clientId
  if (clientSecret) form.client_secret = clientSecret
  const resource = norm.resource || oauth.resource || serverUrl
  if (resource) form.resource = resource
  const scope = norm.scope || oauth.scope
  if (scope) form.scope = scope
  return await postFormToken(tokenUrl, form, serverName, tc, 'refresh')
}

function resourceMetadataUrls(serverUrl) {
  const url = new URL(serverUrl)
  const base = `${url.origin}/.well-known/oauth-protected-resource`
  const out = []
  if (url.pathname && url.pathname !== '/') out.push(base + url.pathname.replace(/\/$/, ''))
  out.push(base)
  return [...new Set(out)]
}

function authServerMetadataUrls(issuer) {
  let url
  try { url = new URL(issuer) } catch { return [] }
  const path = url.pathname && url.pathname !== '/' ? url.pathname.replace(/\/$/, '') : ''
  const origin = url.origin
  const out = []
  if (path) {
    out.push(`${origin}/.well-known/oauth-authorization-server${path}`)
    out.push(`${origin}/.well-known/openid-configuration${path}`)
  } else {
    out.push(`${origin}/.well-known/oauth-authorization-server`)
  }
  out.push(`${origin}${path}/.well-known/openid-configuration`)
  out.push(`${origin}/.well-known/openid-configuration`)
  return [...new Set(out)]
}

function absUrl(value, base) {
  if (typeof value !== 'string' || !value) return ''
  try { return new URL(value, base).href } catch { return value }
}

async function fetchMetadata(url, tc, serverName) {
  const target = secureUrl(url, `OAuth metadata URL for MCP server "${serverName}"`)
  return await httpExchange(target.href, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
  }, tc, requestLabel(serverName, 'metadata'), async res => {
    if (!res.ok) {
      try { await res.body?.cancel() } catch {}
      return null
    }
    const text = await readResponseText(res, tc, requestLabel(serverName, 'metadata'))
    try {
      const data = JSON.parse(text)
      return isObject(data) ? data : null
    } catch { return null }
  })
}

async function discoverOAuth(serverName, serverUrl, oauth, tc) {
  let authorizationUrl = oauth.authorizationUrl
  let tokenUrl = oauth.tokenUrl
  let registrationUrl = oauth.registrationUrl
  let resource = oauth.resource
  let scope = oauth.scope
  let resourceMeta = null
  let authMeta = null
  const needEndpoints = !authorizationUrl || !tokenUrl || (!oauth.clientId && !registrationUrl)
  if (!needEndpoints) return { authorizationUrl, tokenUrl, registrationUrl, resource, scope, resourceMeta, authMeta }

  let issuer = ''
  for (const url of resourceMetadataUrls(serverUrl)) {
    const data = await fetchMetadata(url, tc, serverName)
    if (!data) continue
    resourceMeta = data
    if (!resource && typeof data.resource === 'string' && data.resource) resource = data.resource
    if (!scope && Array.isArray(data.scopes_supported)) {
      scope = data.scopes_supported.filter(item => typeof item === 'string' && item).join(' ')
    }
    if (Array.isArray(data.authorization_servers) && typeof data.authorization_servers[0] === 'string' && data.authorization_servers[0]) {
      issuer = data.authorization_servers[0]
      break
    }
  }
  const issuers = []
  if (issuer) issuers.push(issuer)
  if (authorizationUrl) { try { issuers.push(new URL(authorizationUrl).origin) } catch {} }
  try { issuers.push(new URL(serverUrl).origin) } catch {}
  const uniqueIssuers = [...new Set(issuers)]
  let complete = false
  for (const candidate of uniqueIssuers) {
    for (const url of authServerMetadataUrls(candidate)) {
      const data = await fetchMetadata(url, tc, serverName)
      if (!data) continue
      authMeta = authMeta || data
      if (!authorizationUrl && typeof data.authorization_endpoint === 'string' && data.authorization_endpoint) {
        authorizationUrl = absUrl(data.authorization_endpoint, candidate)
      }
      if (!tokenUrl && typeof data.token_endpoint === 'string' && data.token_endpoint) {
        tokenUrl = absUrl(data.token_endpoint, candidate)
      }
      if (!registrationUrl && typeof data.registration_endpoint === 'string' && data.registration_endpoint) {
        registrationUrl = absUrl(data.registration_endpoint, candidate)
      }
      if (!scope && Array.isArray(data.scopes_supported)) {
        scope = data.scopes_supported.filter(item => typeof item === 'string' && item).join(' ')
      }
      if (authorizationUrl && tokenUrl && (oauth.clientId || registrationUrl)) { complete = true; break }
    }
    if (complete) break
  }
  return { authorizationUrl, tokenUrl, registrationUrl, resource, scope, resourceMeta, authMeta }
}

async function discoverTokenEndpoint(serverName, serverUrl, oauth, tc) {
  const found = await discoverOAuth(serverName, serverUrl, { ...oauth, tokenUrl: '' }, tc)
  return found.tokenUrl
}

async function registerClient(registrationUrl, redirectUri, scope, serverName, tc) {
  const target = secureUrl(registrationUrl, `OAuth registration endpoint for MCP server "${serverName}"`)
  const payload = {
    client_name: 'omp-automation',
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }
  if (scope) payload.scope = scope
  return await httpExchange(target.href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
    body: JSON.stringify(payload),
  }, tc, requestLabel(serverName, 'register'), async res => {
    const text = await readResponseText(res, tc, requestLabel(serverName, 'register'))
    if (!res.ok) fail(69, `OAuth client registration for MCP server "${serverName}" returned ${oauthHttpError(res.status, text)}`)
    let data
    try { data = JSON.parse(text) } catch { fail(69, `OAuth client registration for MCP server "${serverName}" returned invalid JSON`) }
    if (!isObject(data) || typeof data.client_id !== 'string' || !data.client_id) {
      fail(69, `OAuth client registration for MCP server "${serverName}" returned no client_id`)
    }
    return {
      clientId: data.client_id,
      clientSecret: typeof data.client_secret === 'string' && data.client_secret ? data.client_secret : '',
    }
  })
}

function b64url(buffer) {
  return Buffer.from(buffer).toString('base64url')
}

function htmlPage(status, text) {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>omp-automation</title><p>${text}</p>`, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'",
    },
  })
}

function startCallbackServer(redirectUri, callbackPort, expectedState, serverName) {
  let configured = null
  let port = callbackPort ?? 0
  let pathname = '/callback'
  if (redirectUri) {
    const url = httpUrl(redirectUri, `oauth.redirect_uri for MCP server "${serverName}"`)
    if (url.protocol !== 'http:' || url.hostname !== LOCAL_V4) {
      fail(78, `oauth.redirect_uri for MCP server "${serverName}" must be an IPv4 loopback http URL`)
    }
    port = url.port ? Number(url.port) : 80
    pathname = url.pathname || '/callback'
    configured = url.href
  }
  let resolveCallback
  const result = new Promise(resolve => { resolveCallback = resolve })
  let server
  try {
    server = Bun.serve({
      hostname: LOCAL_V4,
      port,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname !== pathname) return new Response('not found', { status: 404 })
        if (request.method !== 'GET') return new Response('method not allowed', { status: 405 })
        const error = url.searchParams.get('error')
        if (error) {
          const description = url.searchParams.get('error_description') || ''
          resolveCallback({ error: description ? `${error}: ${description}` : error })
          return htmlPage(400, 'Login failed. You can close this window.')
        }
        const code = url.searchParams.get('code')
        if (!code) {
          resolveCallback({ error: 'missing authorization code' })
          return htmlPage(400, 'Login failed. You can close this window.')
        }
        if (url.searchParams.get('state') !== expectedState) {
          resolveCallback({ error: 'OAuth callback state mismatch' })
          return htmlPage(400, 'Login failed. You can close this window.')
        }
        resolveCallback({ code })
        return htmlPage(200, 'Login complete. You can close this window.')
      },
      error() { return new Response('callback error', { status: 500 }) },
    })
  } catch (error) {
    fail(78, `cannot listen for OAuth callback on ${LOCAL_V4}:${port}: ${error.message}`)
  }
  const actualPort = server.port ?? port
  if (!configured) configured = `http://${LOCAL_V4}:${actualPort}/callback`
  return { server, redirectUri: configured, result }
}

function waitCallback(promise, timeoutMs, serverName) {
  return new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      reject(Object.assign(new Error(`OAuth login for MCP server "${serverName}" timed out waiting for callback`), { code: 69 }))
    }, timeoutMs)
    promise.then(value => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    }, error => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(error)
    })
  })
}

function openBrowser(url) {
  const [command, args] = process.platform === 'darwin' ? ['/usr/bin/open', [url]] : ['xdg-open', [url]]
  try {
    const child = Bun.spawn([command, ...args], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    child.unref?.()
  } catch {}
}

function loginNetworkTc(server, serverName) {
  return {
    deadline: Date.now() + serverTimeout(server, DEFAULT_TIMEOUT),
    label: `OAuth login for MCP server "${serverName}"`,
    timeoutCode: 69,
  }
}

async function resolveOAuthToken(config, serverName, server, serverUrl, tc, force) {
  const authPath = authPathOf(config)
  if (!authPath) return null
  const loaded = readAuthFile(config, true)
  const entry = selectEntry(loaded.data.servers, serverName, serverUrl)
  if (!entry) return null
  if (!isSecureUrl(serverUrl)) fail(78, `MCP server "${serverName}" uses OAuth; its URL must be https or a loopback address`)
  const norm = normalizeEntry(entry)
  const oauth = oauthConfig(server)
  const skewNow = Date.now()
  const accessValidSoon = norm.access && (norm.expiresAt === null || norm.expiresAt > skewNow + REFRESH_SKEW)
  const accessValidNow = () => norm.access && (norm.expiresAt === null || norm.expiresAt > Date.now())
  const refreshUsable = () => norm.refresh && (norm.refreshExpiresAt === null || norm.refreshExpiresAt > Date.now())
  const expired = () => fail(69, `OAuth login for MCP server "${serverName}" is expired or cannot be refreshed; run mcp-login ${serverName}`)
  if (!force && accessValidSoon) return norm.access
  if (!refreshUsable()) {
    if (!force && accessValidNow()) return norm.access
    expired()
  }
  return await withAuthLock(authPath, tc, async () => {
    const current = readAuthFile(config, true)
    const raw = current.data.servers[serverName]
    const fresh = isObject(raw) ? normalizeEntry(raw) : null
    if (!force && fresh && fresh.access && (fresh.expiresAt === null || fresh.expiresAt > Date.now() + REFRESH_SKEW)) return fresh.access
    if (force && fresh && fresh.access && fresh.access !== norm.access && (fresh.expiresAt === null || fresh.expiresAt > Date.now())) return fresh.access
    const baseEntry = isObject(raw) ? raw : entry
    const baseNorm = fresh || norm
    const baseValidNow = () => baseNorm.access && (baseNorm.expiresAt === null || baseNorm.expiresAt > Date.now())
    const baseRefreshUsable = baseNorm.refresh && (baseNorm.refreshExpiresAt === null || baseNorm.refreshExpiresAt > Date.now())
    if (!baseRefreshUsable) {
      if (!force && baseValidNow()) return baseNorm.access
      expired()
    }
    let tokenUrl = baseNorm.tokenUrl || oauth.tokenUrl
    if (!tokenUrl) tokenUrl = await discoverTokenEndpoint(serverName, serverUrl, oauth, tc)
    if (!tokenUrl) {
      if (!force && baseValidNow()) return baseNorm.access
      fail(69, `no OAuth token endpoint for MCP server "${serverName}"; run mcp-login ${serverName}`)
    }
    let payload
    try {
      payload = await requestRefreshToken(tokenUrl, baseNorm, serverName, tc, oauth, serverUrl)
    } catch (error) {
      if (!force && baseValidNow() && error?.code === 69) return baseNorm.access
      throw error
    }
    const updated = mergeTokenResponse(baseEntry, baseNorm, payload, {
      serverName,
      serverUrl,
      tokenUrl,
      oauth,
      defaultRefresh: baseNorm.refresh,
    })
    current.data.servers[serverName] = updated
    writeAuthFile(authPath, current.data)
    return updated.access_token
  })
}

async function callStdio(config, server, serverName, tool, args, tc) {
  const cwd = resolveCwd(config, server, serverName, tc)
  const env = resolveEnv(config, server, serverName, tc)
  const argv = commandOf(server, serverName)
  if (Date.now() >= tc.deadline) throw timeoutError(tc)
  let proc
  try {
    proc = Bun.spawn(argv, { cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  } catch (error) {
    fail(69, `cannot start stdio MCP server "${serverName}" (${argv[0]}): ${error?.message || error}`)
  }
  const reader = proc.stdout.getReader()
  const sink = proc.stdin
  const decoder = new TextDecoder()
  let buffer = ''
  let nextId = 1
  let timedOut = false
  let initError = null

  const send = async message => {
    try {
      const line = JSON.stringify(message) + '\n'
      const written = sink.write(line)
      if (written && typeof written.then === 'function') await waitDeadline(written, tc)
      if (typeof sink.flush === 'function') await waitDeadline(sink.flush(), tc)
    } catch (error) {
      if (error?.code === tc.timeoutCode) throw error
      fail(69, `cannot write to stdio MCP server "${serverName}": ${error?.message || error}`)
    }
  }

  const readMessage = async () => {
    while (true) {
      const newline = buffer.indexOf('\n')
      if (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        try { return JSON.parse(line) } catch { continue }
      }
      const { done, value } = await waitDeadline(reader.read(), tc)
      if (done) {
        if (value) buffer += decoder.decode(value, { stream: true })
        buffer += decoder.decode()
        const leftover = buffer.trim()
        buffer = ''
        if (leftover) {
          try { return JSON.parse(leftover) } catch {}
        }
        const code = await exitWithin(proc, 50)
        fail(69, `stdio MCP server "${serverName}" closed${code === null ? '' : ` (exit ${code})`}`)
      }
      buffer += decoder.decode(value, { stream: true })
    }
  }

  const rpc = async (method, params) => {
    const id = nextId++
    await send({ jsonrpc: '2.0', id, method, params })
    while (true) {
      const message = await readMessage()
      if (Array.isArray(message)) {
        const hit = message.find(item => isObject(item) && item.id === id)
        if (!hit) continue
        if (hit.error !== undefined && hit.error !== null) fail(1, rpcErrorMessage(hit.error))
        return hit.result === undefined ? null : hit.result
      }
      if (!isObject(message) || message.id !== id) continue
      if (message.error !== undefined && message.error !== null) fail(1, rpcErrorMessage(message.error))
      return message.result === undefined ? null : message.result
    }
  }

  try {
    await rpc('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { ...CLIENT } })
    await send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    const result = await rpc('tools/call', { name: tool, arguments: args })
    return parseMcpValue(unwrapResult(result))
  } catch (error) {
    if (error?.code === tc.timeoutCode) timedOut = true
    throw error
  } finally {
    try { const ending = sink?.end?.(); if (ending && typeof ending.catch === 'function') ending.catch(() => {}) } catch {}
    if (timedOut) {
      try { proc.kill(9) } catch {}
      await exitWithin(proc, 40)
    } else {
      let code = await exitWithin(proc, 200)
      if (code === null) {
        try { proc.kill(15) } catch {}
        code = await exitWithin(proc, 100)
        if (code === null) {
          try { proc.kill(9) } catch {}
          await exitWithin(proc, 50)
        }
      }
    }
    try { await reader.cancel() } catch {}
  }
}

async function callHttp(config, server, serverName, tool, args, tc) {
  const rawUrl = server.url
  if (rawUrl === undefined || rawUrl === null || String(rawUrl) === '') fail(78, `http MCP server "${serverName}" needs url`)
  const serverUrl = httpUrl(expandVars(String(rawUrl)), `url for MCP server "${serverName}"`).href
  const explicitHeaders = resolveHeaders(config, server, serverName, tc)
  const hasExplicitAuth = hasHeader(explicitHeaders, 'authorization')
  if (hasExplicitAuth && !isSecureUrl(serverUrl)) {
    fail(78, `MCP server "${serverName}" sends an Authorization header; its URL must use https unless it is a loopback address`)
  }
  let sessionId = null
  let protocolVersion = PROTOCOL
  let protocolSet = false
  let nextId = 1

  const post = async (payload, forceRefresh = false) => {
    const headers = { ...explicitHeaders }
    let usedOAuth = false
    if (!hasExplicitAuth) {
      const token = await resolveOAuthToken(config, serverName, server, serverUrl, tc, forceRefresh)
      if (token) {
        setHeader(headers, 'Authorization', `Bearer ${token}`)
        usedOAuth = true
      }
    }
    if (!hasHeader(headers, 'user-agent')) setHeader(headers, 'User-Agent', USER_AGENT)
    setHeader(headers, 'Content-Type', 'application/json')
    setHeader(headers, 'Accept', 'application/json, text/event-stream')
    if (protocolSet) setHeader(headers, 'MCP-Protocol-Version', protocolVersion)
    if (sessionId) setHeader(headers, 'Mcp-Session-Id', sessionId)

    const label = requestLabel(serverName, 'call')
    const outcome = await httpExchange(serverUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }, tc, label, async res => {
      const sid = res.headers.get('mcp-session-id')
      if (sid) sessionId = sid
      if (res.status === 401 && !hasExplicitAuth && usedOAuth && !forceRefresh) {
        try { await res.body?.cancel() } catch {}
        return RETRY
      }
      if (!res.ok) {
        let text = ''
        try { text = await readResponseText(res, tc, label) } catch (error) { if (error?.code === tc.timeoutCode) throw error }
        const hint = res.status === 401 && !hasExplicitAuth ? `; run mcp-login ${serverName}` : ''
        const detail = clip(text, 300) || res.statusText || 'request failed'
        fail(69, `MCP HTTP ${res.status} from server "${serverName}": ${detail}${hint}`)
      }
      if (payload.id === undefined) {
        try { await res.body?.cancel() } catch {}
        return null
      }
      const contentType = (res.headers.get('content-type') || '').toLowerCase()
      if (contentType.includes('text/event-stream')) {
        const message = await readSseResponse(res, payload.id, tc)
        if (message === undefined || message === null) fail(69, `MCP server "${serverName}" returned no response to ${payload.method}`)
        if (isObject(message) && message.error !== undefined && message.error !== null) fail(1, rpcErrorMessage(message.error))
        return message
      }
      const text = await readResponseText(res, tc, label)
      if (!text.trim()) fail(69, `MCP server "${serverName}" returned no response to ${payload.method}`)
      let parsed
      try { parsed = JSON.parse(text) } catch (error) {
        fail(69, `MCP server "${serverName}" returned invalid JSON: ${clip(error.message, 200)}`)
      }
      const message = selectJsonMessage(parsed, payload.id)
      if (message === undefined || message === null) fail(69, `MCP server "${serverName}" returned no response to ${payload.method}`)
      if (isObject(message) && message.error !== undefined && message.error !== null) fail(1, rpcErrorMessage(message.error))
      return message
    })
    if (outcome === RETRY) return await post(payload, true)
    return outcome
  }

  const rpc = async (method, params) => {
    const id = nextId++
    const message = await post({ jsonrpc: '2.0', id, method, params })
    if (!isResponseMessage(message, id)) fail(69, `MCP server "${serverName}" returned no response to ${method}`)
    if (message.error !== undefined && message.error !== null) fail(1, rpcErrorMessage(message.error))
    return message.result === undefined ? null : message.result
  }

  const init = await rpc('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { ...CLIENT } })
  if (isObject(init) && typeof init.protocolVersion === 'string' && init.protocolVersion) protocolVersion = init.protocolVersion
  protocolSet = true
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  const result = await rpc('tools/call', { name: tool, arguments: args })
  return parseMcpValue(unwrapResult(result))
}

export async function call(config, serverName, tool, args, timeoutMs) {
  if (typeof serverName !== 'string' || !serverName) fail(78, 'MCP server name is required')
  if (typeof tool !== 'string' || !tool) fail(78, 'MCP tool name is required')
  if (args === undefined) args = {}
  if (!isObject(args)) fail(78, 'tool arguments must be a JSON object')
  const { server } = getServer(config, serverName)
  const kind = transportOf(server, serverName)
  const timeout = callTimeout(server, timeoutMs)
  const tc = { deadline: Date.now() + timeout, label: `MCP ${serverName}.${tool}`, timeoutCode: 124 }
  if (kind === 'stdio') return await callStdio(config, server, serverName, tool, args, tc)
  return await callHttp(config, server, serverName, tool, args, tc)
}

export async function login(config, serverName) {
  if (typeof serverName !== 'string' || !serverName) fail(78, 'MCP server name is required')
  const { server } = getServer(config, serverName)
  const kind = transportOf(server, serverName)
  if (kind !== 'http') fail(78, `OAuth login is only for http MCP servers; server "${serverName}" is ${kind}`)
  const authPath = authPathOf(config)
  if (!authPath) fail(78, 'mcp_auth_file is not set')
  const rawUrl = server.url
  if (rawUrl === undefined || rawUrl === null || String(rawUrl) === '') fail(78, `http MCP server "${serverName}" needs url`)
  const serverUrl = secureUrl(expandVars(String(rawUrl)), `url for MCP server "${serverName}"`).href
  const oauth = oauthConfig(server)

  let callback = null
  try {
    const endpoints = await discoverOAuth(serverName, serverUrl, oauth, loginNetworkTc(server, serverName))
    if (!endpoints.authorizationUrl) fail(78, `OAuth authorization_url is not configured or discoverable for MCP server "${serverName}"`)
    if (!endpoints.tokenUrl) fail(78, `OAuth token_url is not configured or discoverable for MCP server "${serverName}"`)
    const authorizationUrl = secureUrl(endpoints.authorizationUrl, `OAuth authorization endpoint for MCP server "${serverName}"`)
    const tokenUrl = secureUrl(endpoints.tokenUrl, `OAuth token endpoint for MCP server "${serverName}"`).href

    const verifier = b64url(randomBytes(48))
    const challenge = b64url(createHash('sha256').update(verifier).digest())
    const state = b64url(randomBytes(24))
    callback = startCallbackServer(oauth.redirectUri, oauth.callbackPort, state, serverName)

    let clientId = oauth.clientId
    let clientSecret = oauth.clientSecret
    if (!clientId) {
      if (!endpoints.registrationUrl) fail(78, `OAuth client_id is required for MCP server "${serverName}"; set oauth.client_id or allow dynamic client registration`)
      const registered = await registerClient(endpoints.registrationUrl, callback.redirectUri, endpoints.scope, serverName, loginNetworkTc(server, serverName))
      clientId = registered.clientId
      clientSecret = registered.clientSecret
    }
    if (!clientId) fail(78, `OAuth client_id is required for MCP server "${serverName}"`)

    const resource = endpoints.resource || oauth.resource || serverUrl
    const scope = endpoints.scope || oauth.scope
    const authorize = new URL(authorizationUrl.href)
    authorize.searchParams.set('response_type', 'code')
    authorize.searchParams.set('client_id', clientId)
    authorize.searchParams.set('redirect_uri', callback.redirectUri)
    authorize.searchParams.set('state', state)
    authorize.searchParams.set('code_challenge', challenge)
    authorize.searchParams.set('code_challenge_method', 'S256')
    if (scope) authorize.searchParams.set('scope', scope)
    if (resource) authorize.searchParams.set('resource', resource)

    process.stderr.write(`open this URL to authorize MCP server "${serverName}":\n${authorize.href}\n`)
    const launch = oauth.openBrowser === true || (oauth.openBrowser === null && Boolean(process.stdout.isTTY && process.stderr.isTTY))
    if (launch) openBrowser(authorize.href)

    const received = await waitCallback(callback.result, oauth.timeoutMs, serverName)
    if (received.error) fail(69, `OAuth login failed for MCP server "${serverName}": ${clip(received.error, 300)}`)
    const form = {
      grant_type: 'authorization_code',
      code: received.code,
      redirect_uri: callback.redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    }
    if (clientSecret) form.client_secret = clientSecret
    if (resource) form.resource = resource
    const payload = await postFormToken(tokenUrl, form, serverName, loginNetworkTc(server, serverName), 'login')
    const entryBase = {
      url: serverUrl,
      token_url: tokenUrl,
      client_id: clientId,
      resource,
    }
    if (clientSecret) entryBase.client_secret = clientSecret
    const norm = {
      url: serverUrl,
      access: '',
      refresh: '',
      expiresAt: null,
      refreshExpiresAt: null,
      tokenUrl,
      clientId,
      clientSecret,
      resource,
      scope,
    }
    const entry = mergeTokenResponse(entryBase, norm, payload, {
      serverName,
      serverUrl,
      tokenUrl,
      oauth: { ...oauth, scope },
      defaultRefresh: '',
    })
    if (!entry.refresh_token) delete entry.refresh_token
    const tc = loginNetworkTc(server, serverName)
    await withAuthLock(authPath, tc, async () => {
      const current = readAuthFile(config, true)
      current.data.servers[serverName] = entry
      writeAuthFile(authPath, current.data)
    })
    return {
      server: serverName,
      authorized: true,
      expires_at: new Date(entry.expires_at).toISOString(),
      refresh: Boolean(entry.refresh_token),
      scope: entry.scope || null,
    }
  } finally {
    if (callback) {
      try { callback.server.stop(true) } catch {}
    }
  }
}

export function expired(config) {
  try {
    let loaded
    try { loaded = loadMcpConfig(config) } catch { return [] }
    let auth
    try { auth = readAuthFile(config, false) } catch { return [] }
    const now = Date.now()
    const names = []
    for (const [name, server] of Object.entries(loaded.servers)) {
      if (loaded.disabled.has(name) || !isObject(server) || server.enabled === false) continue
      let kind
      try { kind = transportOf(server, name) } catch { continue }
      if (kind !== 'http') continue
      let serverUrl = ''
      if (typeof server.url === 'string' && server.url) {
        try { serverUrl = httpUrl(expandVars(server.url), 'url').href } catch {}
      }
      const raw = auth.data.servers[name]
      if (raw === undefined || raw === null) {
        if (isOAuthMarked(server)) names.push(name)
        continue
      }
      if (!isObject(raw)) { names.push(name); continue }
      const norm = normalizeEntry(raw)
      if (norm.url && serverUrl && norm.url !== serverUrl) { names.push(name); continue }
      if (norm.access && (norm.expiresAt === null || norm.expiresAt > now)) continue
      if (norm.refresh && (norm.refreshExpiresAt === null || norm.refreshExpiresAt > now)) continue
      if (!norm.access && !norm.refresh) { names.push(name); continue }
      names.push(name)
    }
    return names
  } catch {
    return []
  }
}
