import { test, expect, afterAll } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import cases from '../spec/mcp.json'
import { call, login, expired } from '../mcp/index.js'

const root = mkdtempSync(join(tmpdir(), 'mcp-test-'))
const LOOPBACK = ['127', '0', '0', '1'].join('.')
let counter = 0
afterAll(() => rmSync(root, { recursive: true, force: true }))

const FIXTURE_SOURCE = `
import { appendFileSync } from 'node:fs'
const logFile = process.env.FIXTURE_LOG || ''
const note = msg => { if (logFile) appendFileSync(logFile, JSON.stringify(msg) + '\\n') }
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const echoEnv = () => {
  const wanted = (process.env.FIXTURE_ECHO_ENV || '').split(',').filter(Boolean)
  const out = {}
  for (const key of wanted) out[key] = process.env[key] === undefined ? '<absent>' : process.env[key]
  return out
}
const handle = msg => {
  note(msg)
  if (!msg || typeof msg !== 'object') return
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } })
    return
  }
  if (msg.method === 'notifications/initialized') return
  if (msg.method !== 'tools/call') return
  const name = msg.params && msg.params.name
  const args = (msg.params && msg.params.arguments) || {}
  if (name === 'echo') {
    send({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { args, cwd: process.cwd(), env: echoEnv() } } })
    return
  }
  if (name === 'text_json') { send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'warning line\\n{"ok":true}' }] } }); return }
  if (name === 'structured') { send({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { a: 1 }, content: [{ type: 'text', text: 'ignored' }] } }); return }
  if (name === 'plain') { send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }] } }); return }
  if (name === 'raw_empty') { send({ jsonrpc: '2.0', id: msg.id, result: { content: [] } }); return }
  if (name === 'error_text') { send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'Denied by policy' }] } }); return }
  if (name === 'error_structured') { send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, structuredContent: { reason: 'sealed' } } }); return }
  if (name === 'rpc_error') { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such tool' } }); return }
  if (name === 'noisy') {
    process.stdout.write('not-json banner\\n')
    send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'noise' } })
    send({ jsonrpc: '2.0', id: 999, result: { ignored: true } })
    send({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { noisy: true } } })
    return
  }
  if (name === 'slow') return
  if (name === 'crash') { process.exit(2) }
  send({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { unknown: String(name) } } })
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    try { handle(JSON.parse(line)) } catch {}
  }
})
process.stdin.on('end', () => process.exit(0))
`
const fixturePath = join(root, 'stdio-fixture.js')
writeFileSync(fixturePath, FIXTURE_SOURCE)

const moduleUrl = new URL('../mcp/index.js', import.meta.url).href
const runnerPath = join(root, 'login-runner.js')
writeFileSync(runnerPath, `import { login } from ${JSON.stringify(moduleUrl)}
const [settingsPath, serverName] = process.argv.slice(2)
const settings = JSON.parse(await Bun.file(settingsPath).text())
try {
  const value = await login(settings, serverName)
  process.stdout.write(JSON.stringify({ ok: true, value }))
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error.code ?? 70, error: error.message }))
  process.exitCode = Number.isInteger(error.code) ? error.code : 1
}
`)

function workspace(name) {
  const dir = join(root, `${name}-${++counter}`)
  const dataDir = join(dir, 'data')
  const homeDir = join(dir, 'home')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  return { dir, dataDir, homeDir, authFile: join(dataDir, 'mcp-auth.json') }
}

function configFile(ws, servers, extra = {}, name = 'mcp.json') {
  const path = join(ws.dir, name)
  writeFileSync(path, JSON.stringify({ mcpServers: servers, ...extra }))
  return path
}

function settings(ws, mcpConfig) {
  return { data_dir: ws.dataDir, mcp_config: mcpConfig, mcp_auth_file: ws.authFile }
}

async function fails(promise, code, text = '') {
  let error
  try {
    await promise
  } catch (caught) {
    error = caught
  }
  expect(error, 'expected the promise to reject').toBeDefined()
  expect(error.code).toBe(code)
  if (text) expect(error.message).toContain(text)
}

function readChunk(reader, ms) {
  return new Promise(resolve => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; resolve({ timeout: true }) } }, ms)
    reader.read().then(chunk => {
      if (!done) { done = true; clearTimeout(timer); resolve(chunk) }
    }, error => {
      if (!done) { done = true; clearTimeout(timer); resolve({ done: true, error }) }
    })
  })
}

async function runLogin(ws, configPath, serverName, { visit = true, state = null } = {}) {
  const settingsPath = join(ws.dir, `settings-${++counter}.json`)
  writeFileSync(settingsPath, JSON.stringify(settings(ws, configPath)))
  const proc = Bun.spawn([process.execPath, runnerPath, settingsPath, serverName], {
    env: { ...process.env, HOME: ws.homeDir },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let finished = false
  try {
    const decoder = new TextDecoder()
    const stderrReader = proc.stderr.getReader()
    let stderr = ''
    let authorizeUrl = null
    const deadline = Date.now() + 5000
    while (authorizeUrl === null) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const chunk = await readChunk(stderrReader, remaining)
      if (chunk.timeout || chunk.done) break
      stderr += decoder.decode(chunk.value, { stream: true })
      const match = stderr.match(/https?:\/\/[^\s]+/)
      if (match) authorizeUrl = match[0]
    }
    let callbackStatus = null
    if (authorizeUrl && visit) {
      try { await stderrReader.cancel() } catch {}
      const authorize = new URL(authorizeUrl)
      if (state) state.expectedChallenge = authorize.searchParams.get('code_challenge')
      const redirect = authorize.searchParams.get('redirect_uri')
      if (!redirect) throw new Error('authorization URL has no redirect_uri')
      const target = new URL(redirect)
      target.searchParams.set('code', cases.oauth.code)
      target.searchParams.set('state', authorize.searchParams.get('state') || '')
      const response = await fetch(target)
      callbackStatus = response.status
      await response.text()
    }
    const raw = await new Response(proc.stdout).text()
    const exitCode = await proc.exited
    finished = true
    let stdout = null
    try { stdout = JSON.parse(raw) } catch {}
    return { stdout, raw, stderr, exitCode, callbackStatus, authorize: authorizeUrl ? new URL(authorizeUrl) : null }
  } finally {
    if (!finished) {
      try { proc.kill(9) } catch {}
      try { await proc.exited } catch {}
    }
  }
}

function startHttpFixture() {
  const requests = []
  const server = Bun.serve({
    hostname: LOOPBACK,
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname !== '/mcp') return new Response('not found', { status: 404 })
      let body
      try { body = JSON.parse(await req.text()) } catch { return new Response('bad', { status: 400 }) }
      requests.push({ method: body.method, id: body.id, body, headers: Object.fromEntries(req.headers.entries()) })
      if (body.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: cases.http.protocol, capabilities: {}, serverInfo: { name: 'http', version: '1' } },
        }, { headers: { 'Mcp-Session-Id': cases.http.session } })
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/call') {
        const name = body.params?.name
        if (req.headers.get('mcp-session-id') !== cases.http.session) {
          return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'session required' } }, { status: 400 })
        }
        if (name === 'echo') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              structuredContent: {
                args: body.params.arguments,
                session: req.headers.get('mcp-session-id'),
                protocol: req.headers.get('mcp-protocol-version'),
              },
            },
          })
        }
        if (name === 'sse') {
          const payload = [
            'event: message',
            'data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'working' } }),
            '',
            'data: ' + JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(cases.results.http_sse) }] } }),
            '',
            '',
          ].join('\n')
          return new Response(payload, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        if (name === 'empty_json') return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
        if (name === 'wrong_id') {
          return Response.json({ jsonrpc: '2.0', id: body.id + 1000, result: { structuredContent: { wrong: true } } })
        }
        if (name === 'sse_notifications') {
          const payload = [
            'event: message',
            'data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'working' } }),
            '',
            '',
          ].join('\n')
          return new Response(payload, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        if (name === 'rpc_error') {
          return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: cases.results.rpc_error } })
        }
        if (name === 'bad_json') return new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } })
        if (name === 'unauthorized') return new Response('denied', { status: 401 })
        if (name === 'slow') {
          await Bun.sleep(300)
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { late: true } } })
        }
      }
      return new Response('bad', { status: 400 })
    },
  })
  return { server, requests, base: `http://${LOOPBACK}:${server.port}` }
}

function startOAuthFixture() {
  const state = {
    validAccess: cases.oauth.access,
    expectedChallenge: null,
    dynamicClientId: null,
    tokenRequests: [],
    mcpRequests: [],
    metaRequests: [],
    registerRequests: [],
  }
  const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
  const server = Bun.serve({
    hostname: LOOPBACK,
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const origin = url.origin
      if (url.pathname === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await req.text())
        const grant = form.get('grant_type') || ''
        state.tokenRequests.push({
          grant_type: grant,
          client_id: form.get('client_id') || '',
          client_secret: form.get('client_secret') || '',
          refresh_token: form.get('refresh_token') || '',
          code: form.get('code') || '',
          redirect_uri: form.get('redirect_uri') || '',
          code_verifier: form.get('code_verifier') || '',
          resource: form.get('resource') || '',
          scope: form.get('scope') || '',
        })
        const expectedClient = state.dynamicClientId || cases.oauth.client_id
        if ((form.get('client_id') || '') !== expectedClient) {
          return json({ error: 'invalid_client', error_description: 'client mismatch' }, 400)
        }
        if (!state.dynamicClientId && form.get('client_secret') !== cases.oauth.client_secret) {
          return json({ error: 'invalid_client', error_description: 'secret mismatch' }, 401)
        }
        if (grant === 'authorization_code') {
          const verifier = form.get('code_verifier') || ''
          const digest = createHash('sha256').update(verifier).digest('base64url')
          if (form.get('code') !== cases.oauth.code) return json({ error: 'invalid_grant', error_description: 'bad code' }, 400)
          if (!state.expectedChallenge || digest !== state.expectedChallenge) {
            return json({ error: 'invalid_grant', error_description: 'bad pkce' }, 400)
          }
          state.validAccess = cases.oauth.access
          return json({
            access_token: cases.oauth.access,
            refresh_token: cases.oauth.refresh,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: cases.oauth.scope,
          })
        }
        if (grant === 'refresh_token') {
          const token = form.get('refresh_token') || ''
          if (token === cases.oauth.refresh) {
            state.validAccess = cases.oauth.access2
            return json({ access_token: cases.oauth.access2, refresh_token: cases.oauth.refresh2, token_type: 'Bearer', expires_in: 3600 })
          }
          if (token === cases.oauth.refresh2) {
            state.validAccess = cases.oauth.access3
            return json({ access_token: cases.oauth.access3, refresh_token: cases.oauth.refresh3, token_type: 'Bearer', expires_in: 3600 })
          }
          return json({ error: 'invalid_grant', error_description: 'unknown refresh token' }, 400)
        }
        return json({ error: 'unsupported_grant_type' }, 400)
      }
      if (url.pathname === '/register' && req.method === 'POST') {
        let body = null
        try { body = await req.json() } catch {}
        state.registerRequests.push(body)
        state.dynamicClientId = cases.oauth.dynamic_client
        return json({ client_id: cases.oauth.dynamic_client }, 201)
      }
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        state.metaRequests.push({ path: url.pathname, kind: 'resource' })
        return json({ resource: origin + '/mcp', authorization_servers: [origin], scopes_supported: [cases.oauth.scope] })
      }
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server') || url.pathname.startsWith('/.well-known/openid-configuration')) {
        state.metaRequests.push({ path: url.pathname, kind: 'auth' })
        return json({
          issuer: origin,
          authorization_endpoint: origin + '/authorize',
          token_endpoint: origin + '/token',
          registration_endpoint: origin + '/register',
          scopes_supported: [cases.oauth.scope],
        })
      }
      if (url.pathname === '/authorize') return new Response('authorize not used', { status: 400 })
      if (url.pathname === '/mcp' && req.method === 'POST') {
        let body = null
        try { body = JSON.parse(await req.text()) } catch {}
        state.mcpRequests.push({
          method: body?.method,
          auth: req.headers.get('authorization') || '',
          session: req.headers.get('mcp-session-id') || '',
          body,
        })
        if (!body || typeof body !== 'object') return json({ error: 'bad_request' }, 400)
        if ((req.headers.get('authorization') || '') !== 'Bearer ' + state.validAccess) {
          return new Response('unauthorized', { status: 401 })
        }
        if (body.method === 'initialize') {
          return json({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: cases.http.protocol, capabilities: {}, serverInfo: { name: 'oauth', version: '1' } },
          }, 200, { 'Mcp-Session-Id': 'oauth-session' })
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (body.method === 'tools/call') {
          return json({
            jsonrpc: '2.0',
            id: body.id,
            result: { structuredContent: { authorized: true, args: (body.params && body.params.arguments) || {} } },
          })
        }
        return json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown method' } })
      }
      return json({ error: 'not_found' }, 404)
    },
  })
  return { server, state, base: `http://${LOOPBACK}:${server.port}` }
}

test('stdio: handshake, result mapping, noise, errors, deadline', async () => {
  const ws = workspace('stdio')
  const logPath = join(ws.dir, 'stdio.log')
  const cfg = configFile(ws, {
    fixture: { type: 'stdio', command: [process.execPath, fixturePath], env: { FIXTURE_LOG: logPath } },
  })
  const base = settings(ws, cfg)
  const first = await call(base, 'fixture', 'echo', { text: 'é' }, 2000)
  expect(first.args).toEqual({ text: 'é' })
  const expectedCwd = cases.expand.cwd_default === 'data_dir' ? ws.dataDir : cases.expand.cwd_default
  expect(realpathSync(first.cwd)).toBe(realpathSync(expectedCwd))
  const log = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(log.map(entry => entry.method)).toEqual(cases.protocol.methods)
  expect(log[0].params.protocolVersion).toBe(cases.protocol.version)
  expect(log[0].params.clientInfo.name).toBe(cases.protocol.client)
  expect(log[1].id).toBeUndefined()
  expect(log[2].params).toEqual({ name: 'echo', arguments: { text: 'é' } })
  expect(await call(base, 'fixture', 'text_json', {}, 2000)).toEqual(cases.results.text_json)
  expect(await call(base, 'fixture', 'structured', {}, 2000)).toEqual(cases.results.structured)
  expect(await call(base, 'fixture', 'plain', {}, 2000)).toBe(cases.results.plain)
  expect(await call(base, 'fixture', 'raw_empty', {}, 2000)).toEqual(cases.results.raw_empty)
  expect(await call(base, 'fixture', 'noisy', {}, 2000)).toEqual(cases.results.noisy)
  await fails(call(base, 'fixture', 'error_text', {}, 2000), cases.errors.failed, cases.results.error_text)
  await fails(call(base, 'fixture', 'error_structured', {}, 2000), cases.errors.failed, cases.results.error_structured)
  await fails(call(base, 'fixture', 'rpc_error', {}, 2000), cases.errors.failed, cases.results.rpc_error)
  await fails(call(base, 'fixture', 'crash', {}, 2000), cases.errors.unreachable, 'closed')
  const started = Date.now()
  await fails(call(base, 'fixture', 'slow', {}, cases.timeout.ms), cases.errors.timeout, 'timed out')
  expect(Date.now() - started).toBeLessThan(2000)
  const alt = join(ws.dir, 'alt.json')
  writeFileSync(alt, JSON.stringify({
    mcp: { servers: { fixture: { type: 'stdio', command: [process.execPath, fixturePath] } } },
  }))
  expect((await call(settings(ws, alt), 'fixture', 'echo', { alt: true }, 2000)).args).toEqual({ alt: true })
})

test('stdio: env, cwd and command expansion plus settings errors', async () => {
  const ws = workspace('expand')
  const subdir = join(ws.dataDir, 'sub')
  mkdirSync(subdir, { recursive: true })
  const saved = {}
  const set = (key, value) => {
    if (!(key in saved)) saved[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  set('MCP_TEST_SET', 'from-env')
  set('MCP_TEST_EMPTY', '')
  set('MCP_TEST_REMOVE', 'present')
  set('MCP_TEST_DEFAULT', undefined)
  set('MCP_TEST_MISSING', undefined)
  set('MCP_TEST_UNSET_NAME', undefined)
  set('MCP_TEST_BUN', process.execPath)
  set('MCP_TEST_FIXTURE', fixturePath)
  set('MCP_TEST_DIR', subdir)
  try {
    const cfg = configFile(ws, {
      fixture: {
        command: '"${MCP_TEST_BUN}" "${MCP_TEST_FIXTURE}"',
        cwd: '${MCP_TEST_DIR}',
        args: ['ignored'],
        env: {
          FIXTURE_ECHO_ENV: 'SET,DEF,MISS,DEF_EMPTY,DYNAMIC,MCP_TEST_REMOVE,BARE,BARE_UNSET',
          SET: '${MCP_TEST_SET}',
          DEF: '${MCP_TEST_DEFAULT:-fallback}',
          MISS: '${MCP_TEST_MISSING}',
          DEF_EMPTY: '${MCP_TEST_EMPTY:-fallback}',
          DYNAMIC: '!printf dyn',
          MCP_TEST_REMOVE: '!false',
          BARE: 'MCP_TEST_SET',
          BARE_UNSET: 'MCP_TEST_UNSET_NAME',
        },
      },
    })
    const result = await call(settings(ws, cfg), 'fixture', 'echo', {}, 3000)
    expect(result.env).toEqual(cases.expand.env)
    const expectedSubdir = cases.expand.cwd_expanded === 'subdir' ? subdir : cases.expand.cwd_expanded
    expect(realpathSync(result.cwd)).toBe(realpathSync(expectedSubdir))
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  const bad = workspace('errors')
  const missing = settings(bad, join(bad.dir, 'missing.json'))
  await fails(call(missing, 'x', 'y', {}), cases.errors.settings, 'mcp_config')
  await fails(call({ data_dir: bad.dataDir, mcp_auth_file: bad.authFile }, 'x', 'y', {}), cases.errors.settings, 'mcp_config')
  const broken = join(bad.dir, 'broken.json')
  writeFileSync(broken, '{not json')
  await fails(call(settings(bad, broken), 'x', 'y', {}), cases.errors.settings, 'MCP config')
  const offCfg = configFile(bad, {
    off: { command: [process.execPath, fixturePath], enabled: false },
    named: { command: [process.execPath, fixturePath] },
    weird: { type: 'websocket', url: 'ws://localhost:1' },
    empty: { type: 'stdio' },
  }, { disabledServers: ['named'] })
  await fails(call(settings(bad, offCfg), 'missing', 'y', {}), cases.errors.settings, 'not configured')
  await fails(call(settings(bad, offCfg), 'off', 'y', {}), cases.errors.settings, 'disabled')
  await fails(call(settings(bad, offCfg), 'named', 'y', {}), cases.errors.settings, 'disabled')
  await fails(call(settings(bad, offCfg), 'weird', 'y', {}), cases.errors.settings, 'transport')
  await fails(call(settings(bad, offCfg), 'empty', 'y', {}), cases.errors.settings, 'command')
  await fails(call(settings(bad, offCfg), 'named', 'y', []), cases.errors.settings, 'arguments')
  const slowCfg = configFile(bad, {
    slow: { type: 'stdio', command: [process.execPath, fixturePath], timeout: cases.timeout.ms },
  }, {}, 'slow.json')
  await fails(call(settings(bad, slowCfg), 'slow', 'slow', {}), cases.errors.timeout, 'timed out')
  const noBinCfg = configFile(bad, {
    noBin: { type: 'stdio', command: '/nonexistent/mcp-fixture' },
  }, {}, 'nobin.json')
  await fails(call(settings(bad, noBinCfg), 'noBin', 'x', {}, 1000), cases.errors.unreachable, 'stdio')
})

test('http/sse: session, protocol, result mapping, errors and deadline', async () => {
  const ws = workspace('http')
  const fixture = startHttpFixture()
  try {
    const cfg = configFile(ws, { remote: { type: 'http', url: `${fixture.base}/mcp` } })
    const base = settings(ws, cfg)
    const result = await call(base, 'remote', 'echo', cases.results.http_echo, 2000)
    expect(result.args).toEqual(cases.results.http_echo)
    expect(result.session).toBe(cases.http.session)
    expect(result.protocol).toBe(cases.http.protocol)
    expect(fixture.requests.map(entry => entry.method)).toEqual(cases.protocol.methods)
    const [init, note, tool] = fixture.requests
    expect(init.body.params.protocolVersion).toBe(cases.protocol.version)
    expect(init.body.params.clientInfo.name).toBe(cases.protocol.client)
    expect(init.headers.accept).toContain('text/event-stream')
    expect(note.headers['mcp-session-id']).toBe(cases.http.session)
    expect(note.headers['mcp-protocol-version']).toBe(cases.http.protocol)
    expect(tool.headers['mcp-session-id']).toBe(cases.http.session)
    expect(tool.headers['mcp-protocol-version']).toBe(cases.http.protocol)
    expect(tool.headers['content-type']).toContain('application/json')
    expect(await call(base, 'remote', 'sse', {}, 2000)).toEqual(cases.results.http_sse)
    for (const tool of cases.http.no_response_tools) {
      await fails(call(base, 'remote', tool, {}, 2000), cases.errors.unreachable, 'no response')
    }
    await fails(call(base, 'remote', 'rpc_error', {}, 2000), cases.errors.failed, cases.results.rpc_error)
    await fails(call(base, 'remote', 'bad_json', {}, 2000), cases.errors.unreachable, 'invalid JSON')
    await fails(call(base, 'remote', 'unauthorized', {}, 2000), cases.errors.unreachable, '401')
    const started = Date.now()
    await fails(call(base, 'remote', 'slow', {}, cases.timeout.ms), cases.errors.timeout, 'timed out')
    expect(Date.now() - started).toBeLessThan(2000)
  } finally {
    fixture.server.stop(true)
  }
  const dead = Bun.serve({ hostname: LOOPBACK, port: 0, fetch() { return new Response('') } })
  const deadPort = dead.port
  dead.stop(true)
  const deadWs = workspace('dead')
  const deadCfg = configFile(deadWs, { remote: { type: 'http', url: `http://${LOOPBACK}:${deadPort}/mcp` } })
  await fails(call(settings(deadWs, deadCfg), 'remote', 'echo', {}, 1500), cases.errors.unreachable, 'failed')
})

test('oauth: login stores a private isolated token file; call, refresh, 401 retry', async () => {
  const ws = workspace('oauth')
  const fixture = startOAuthFixture()
  try {
    const cfg = configFile(ws, {
      oauth: {
        type: 'http',
        url: `${fixture.base}/mcp`,
        timeout: 3000,
        oauth: {
          authorization_url: `${fixture.base}/authorize`,
          token_url: `${fixture.base}/token`,
          client_id: cases.oauth.client_id,
          client_secret: cases.oauth.client_secret,
          scope: cases.oauth.scope,
          open_browser: false,
          timeout_ms: 3000,
        },
      },
    })
    const ompDir = join(ws.homeDir, '.omp', 'agent')
    mkdirSync(ompDir, { recursive: true })
    const fakeDb = join(ompDir, 'agent.db')
    writeFileSync(fakeDb, 'untouched-omp-store')
    const loginResult = await runLogin(ws, cfg, 'oauth', { state: fixture.state })
    expect(loginResult.exitCode, loginResult.stderr + loginResult.raw).toBe(0)
    expect(loginResult.stdout?.ok).toBe(true)
    expect(loginResult.stdout.value).toMatchObject({
      server: 'oauth',
      authorized: true,
      refresh: true,
      scope: cases.oauth.scope,
    })
    expect(Number.isFinite(Date.parse(loginResult.stdout.value.expires_at))).toBe(true)
    expect(loginResult.raw).not.toContain(cases.oauth.access)
    expect(loginResult.raw).not.toContain(cases.oauth.refresh)
    expect(loginResult.raw).not.toContain(cases.oauth.client_secret)
    expect(readFileSync(fakeDb, 'utf8')).toBe('untouched-omp-store')
    const mode = parseInt(cases.permission, 8)
    expect(statSync(ws.authFile).mode & 0o777).toBe(mode)
    let auth = JSON.parse(readFileSync(ws.authFile, 'utf8'))
    expect(auth.servers.oauth).toMatchObject({
      url: `${fixture.base}/mcp`,
      token_url: `${fixture.base}/token`,
      client_id: cases.oauth.client_id,
      client_secret: cases.oauth.client_secret,
      access_token: cases.oauth.access,
      refresh_token: cases.oauth.refresh,
      scope: cases.oauth.scope,
    })
    expect(auth.servers.oauth.expires_at).toBeGreaterThan(Date.now())
    expect(fixture.state.tokenRequests[0]).toMatchObject({
      grant_type: 'authorization_code',
      client_id: cases.oauth.client_id,
      client_secret: cases.oauth.client_secret,
      code: cases.oauth.code,
      resource: `${fixture.base}/mcp`,
    })
    expect(loginResult.authorize.searchParams.get('client_id')).toBe(cases.oauth.client_id)
    expect(loginResult.authorize.searchParams.get('response_type')).toBe('code')
    expect(loginResult.authorize.searchParams.get('code_challenge_method')).toBe('S256')

    const base = settings(ws, cfg)
    const first = await call(base, 'oauth', 'whoami', { one: 1 }, 3000)
    expect(first).toEqual({ authorized: true, args: { one: 1 } })
    expect(fixture.state.mcpRequests.at(-1).auth).toBe(`Bearer ${cases.oauth.access}`)

    auth = JSON.parse(readFileSync(ws.authFile, 'utf8'))
    auth.servers.oauth.expires_at = Date.now() - 1000
    writeFileSync(ws.authFile, JSON.stringify(auth))
    const refreshed = await call(base, 'oauth', 'whoami', { two: 2 }, 3000)
    expect(refreshed).toEqual({ authorized: true, args: { two: 2 } })
    expect(fixture.state.tokenRequests.at(-1)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: cases.oauth.refresh,
      client_id: cases.oauth.client_id,
      client_secret: cases.oauth.client_secret,
      resource: `${fixture.base}/mcp`,
    })
    expect(statSync(ws.authFile).mode & 0o777).toBe(mode)
    auth = JSON.parse(readFileSync(ws.authFile, 'utf8'))
    expect(auth.servers.oauth.access_token).toBe(cases.oauth.access2)
    expect(auth.servers.oauth.refresh_token).toBe(cases.oauth.refresh2)
    expect(fixture.state.mcpRequests.at(-1).auth).toBe(`Bearer ${cases.oauth.access2}`)

    fixture.state.validAccess = cases.oauth.access3
    const retried = await call(base, 'oauth', 'whoami', { three: 3 }, 3000)
    expect(retried).toEqual({ authorized: true, args: { three: 3 } })
    expect(fixture.state.tokenRequests.at(-1)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: cases.oauth.refresh2,
    })
    auth = JSON.parse(readFileSync(ws.authFile, 'utf8'))
    expect(auth.servers.oauth.access_token).toBe(cases.oauth.access3)
    expect(auth.servers.oauth.refresh_token).toBe(cases.oauth.refresh3)
    expect(fixture.state.mcpRequests.at(-1).auth).toBe(`Bearer ${cases.oauth.access3}`)
    expect(statSync(ws.authFile).mode & 0o777).toBe(mode)
    expect(expired(base)).toEqual([])
  } finally {
    fixture.server.stop(true)
  }
})

test('oauth: discovery and dynamic client registration', async () => {
  const ws = workspace('discover')
  const fixture = startOAuthFixture()
  try {
    const cfg = configFile(ws, {
      discovered: {
        type: 'http',
        url: `${fixture.base}/mcp`,
        oauth: { open_browser: false, timeout_ms: 3000 },
      },
    })
    const result = await runLogin(ws, cfg, 'discovered', { state: fixture.state })
    expect(result.exitCode, result.stderr + result.raw).toBe(0)
    expect(result.stdout?.ok).toBe(true)
    expect(result.stdout.value).toMatchObject({
      server: 'discovered',
      authorized: true,
      refresh: true,
      scope: cases.oauth.scope,
    })
    expect(fixture.state.metaRequests.some(item => item.kind === 'resource')).toBe(true)
    expect(fixture.state.metaRequests.some(item => item.kind === 'auth')).toBe(true)
    expect(fixture.state.registerRequests.length).toBe(1)
    expect(fixture.state.registerRequests[0].client_name).toBe('omp-automation')
    expect(fixture.state.registerRequests[0].grant_types).toContain('refresh_token')
    expect(fixture.state.registerRequests[0].redirect_uris[0].startsWith('http://' + LOOPBACK + ':')).toBe(true)
    expect(fixture.state.tokenRequests[0]).toMatchObject({
      grant_type: 'authorization_code',
      client_id: cases.oauth.dynamic_client,
      resource: `${fixture.base}/mcp`,
    })
    const auth = JSON.parse(readFileSync(ws.authFile, 'utf8'))
    expect(auth.servers.discovered.client_id).toBe(cases.oauth.dynamic_client)
    expect(auth.servers.discovered.client_secret).toBeUndefined()
    expect(result.raw).not.toContain(cases.oauth.access)
  } finally {
    fixture.server.stop(true)
  }
})

test('oauth: login rejects bad settings and maps callback timeout to 69', async () => {
  const ws = workspace('login-errors')
  const fixture = startOAuthFixture()
  try {
    const cfg = configFile(ws, {
      stdio: { type: 'stdio', command: [process.execPath, fixturePath] },
      oauth: {
        type: 'http',
        url: `${fixture.base}/mcp`,
        timeout: 1000,
        oauth: {
          authorization_url: `${fixture.base}/authorize`,
          token_url: `${fixture.base}/token`,
          client_id: cases.oauth.client_id,
          client_secret: cases.oauth.client_secret,
          open_browser: false,
          timeout_ms: 100,
        },
      },
      ipv6: {
        type: 'http',
        url: `${fixture.base}/mcp`,
        oauth: {
          authorization_url: `${fixture.base}/authorize`,
          token_url: `${fixture.base}/token`,
          client_id: cases.oauth.client_id,
          redirect_uri: cases.oauth.redirect_ipv6,
          open_browser: false,
        },
      },
    }, {}, 'errors.json')
    const base = settings(ws, cfg)
    await fails(login(base, 'missing'), cases.errors.settings, 'not configured')
    await fails(login(base, 'stdio'), cases.errors.settings, 'http')
    await fails(login(base, 'ipv6'), cases.errors.settings, 'redirect_uri')
    await fails(login({ data_dir: ws.dataDir, mcp_config: cfg }, 'oauth'), cases.errors.settings, 'mcp_auth_file')
    const timedOut = await runLogin(ws, cfg, 'oauth', { visit: false })
    expect(timedOut.exitCode, timedOut.stderr + timedOut.raw).toBe(cases.errors.unreachable)
    expect(timedOut.stdout?.ok).toBe(false)
    expect(timedOut.stdout?.code).toBe(cases.errors.unreachable)
    expect(timedOut.stdout?.error).toContain('timed out')
    expect(timedOut.authorize).not.toBeNull()
  } finally {
    fixture.server.stop(true)
  }
})

test('expired: local, tolerant, and limited to configured enabled OAuth servers', () => {
  const ws = workspace('expired')
  const cfg = configFile(ws, {
    oauth: { type: 'http', url: 'http://localhost:9/mcp', oauth: {} },
    plain: { type: 'http', url: 'http://localhost:9/mcp' },
    off: { type: 'http', url: 'http://localhost:9/mcp', oauth: {}, enabled: false },
  })
  const base = settings(ws, cfg)
  const writeAuth = data => {
    if (data === null) { rmSync(ws.authFile, { force: true }); return }
    writeFileSync(ws.authFile, typeof data === 'string' ? data : JSON.stringify(data))
  }
  const entry = fields => ({ format: 1, servers: { oauth: { url: 'http://localhost:9/mcp', ...fields } } })
  const exp = cases.expired
  writeAuth(entry({ access_token: 'a', expires_at: Date.now() + 60000 }))
  expect(expired(base)).toEqual(exp.valid)
  writeAuth(entry({ access_token: 'a', expires_at: Date.now() - 1000 }))
  expect(expired(base)).toEqual(exp.expired_no_refresh)
  writeAuth(entry({ access_token: 'a', expires_at: Date.now() - 1000, refresh_token: 'r' }))
  expect(expired(base)).toEqual(exp.refreshable)
  writeAuth(entry({ access_token: 'a', expires_at: Date.now() - 1000, refresh_token: 'r', refresh_expires_at: Date.now() - 1000 }))
  expect(expired(base)).toEqual(exp.refresh_expired)
  writeAuth(null)
  expect(expired(base)).toEqual(exp.missing_oauth)
  writeAuth('{not json')
  expect(expired(base)).toEqual(exp.malformed)
  writeAuth({ format: 1, servers: { oauth: { url: 'http://localhost:9/other', access_token: 'a', expires_at: Date.now() + 60000 } } })
  expect(expired(base)).toEqual(exp.url_changed)
  writeAuth(entry({ access_token: 'a', expires_at: Date.now() - 1000 }))
  expect(expired(base)).toEqual(exp.expired_no_refresh)
  const disabled = configFile(ws, {
    oauth: { type: 'http', url: 'http://localhost:9/mcp', oauth: {} },
    plain: { type: 'http', url: 'http://localhost:9/mcp' },
  }, { disabledServers: ['oauth'] }, 'disabled.json')
  expect(expired(settings(ws, disabled))).toEqual(exp.disabled)
  const top = configFile(ws, {
    top: {
      type: 'http',
      url: 'http://localhost:9/mcp',
      token_url: 'http://localhost:9/token',
      client_id: 'top-client',
    },
  }, {}, 'top.json')
  writeAuth(null)
  expect(expired(settings(ws, top))).toEqual(exp.top_missing)
  writeAuth({ format: 1, servers: { top: { url: 'http://localhost:9/mcp', access_token: 'a', expires_at: Date.now() + 60000 } } })
  expect(expired(settings(ws, top))).toEqual(exp.valid)
  expect(expired({})).toEqual([])
})
