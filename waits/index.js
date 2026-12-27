import { randomUUID } from 'node:crypto'
import { fail, fields } from '../core.js'
import * as mcp from '../mcp/index.js'
import * as reports from '../reports/index.js'

const LEASE_MS = 60_000
const POLL_MS = 120_000
const TIMEOUT_MS = 60_000
const OPTION_KEYS = ['server', 'create_tool', 'get_tool', 'request', 'poll_ms', 'timeout_ms']
const LEGACY_KEYS = OPTION_KEYS.slice(0, 4)

const checking = new Map()

function string(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    fail(78, `${label} must be a nonempty string`)
  }
  return value
}

function positive(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) fail(78, `${label} must be a positive integer`)
  return value
}

function deadline(value, now) {
  if (value instanceof Date) value = value.getTime()
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    if (!Number.isFinite(ms)) fail(78, 'until must be an ISO time or integer milliseconds')
    value = ms
  }
  if (!Number.isSafeInteger(value) || Math.abs(value) > 8.64e15) fail(78, 'until must be an ISO time or integer milliseconds')
  if (value <= now) fail(78, 'until must be in the future')
  return value
}

function json(value, label) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    fail(78, `${label} must be JSON serializable`)
  }
  if (typeof text !== 'string') fail(78, `${label} must be JSON serializable`)
  return text
}

function stored(text) {
  if (text == null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function noticeId(key) {
  return `approval:${key}`
}

function addNotice(s, key, summary) {
  reports.notice(s, noticeId(key), `approval waiting: ${summary || key}`, 'answer the approval on your phone')
}

function removeNotice(s, key) {
  reports.clear(s, noticeId(key))
}

function changed(result) {
  return Number(result.changes) === 1
}

function brief(error, limit = 2000) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
}

export function init(s) {
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS waits (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      job_id TEXT,
      chat TEXT,
      state TEXT NOT NULL,
      digest TEXT,
      summary TEXT,
      until INTEGER NOT NULL,
      text TEXT,
      result_json TEXT,
      lease TEXT,
      lease_until INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      protocol TEXT,
      server TEXT,
      tool TEXT,
      create_tool TEXT,
      get_tool TEXT,
      request_json TEXT,
      ask_id TEXT,
      poll_ms INTEGER,
      timeout_ms INTEGER,
      next_poll_at INTEGER,
      last_polled_at INTEGER,
      last_error TEXT,
      response_json TEXT,
      check_until INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS waits_job_idx ON waits(job_id, state);
    CREATE INDEX IF NOT EXISTS waits_chat_idx ON waits(kind, chat, state, seq);
    CREATE INDEX IF NOT EXISTS waits_poll_idx ON waits(kind, state, next_poll_at);
    CREATE UNIQUE INDEX IF NOT EXISTS waits_ask_idx ON waits(ask_id) WHERE ask_id IS NOT NULL;
  `)
}

export function approval(s, jobId, digest, summary, until, options = {}) {
  const now = Date.now()
  jobId = string(jobId, 'jobId')
  digest = string(digest, 'digest')
  summary = string(summary, 'summary')
  until = deadline(until, now)
  fields(options, OPTION_KEYS, 'approval option')
  const pollMs = options.poll_ms === undefined ? POLL_MS : positive(options.poll_ms, 'poll_ms')
  const timeoutMs = options.timeout_ms === undefined ? TIMEOUT_MS : positive(options.timeout_ms, 'timeout_ms')
  const legacy = LEGACY_KEYS.some(name => Object.hasOwn(options, name))
  let protocol
  let server
  let tool = null
  let createTool = null
  let getTool = null
  let requestJson = null
  if (legacy) {
    const missing = LEGACY_KEYS.filter(name => !Object.hasOwn(options, name))
    if (missing.length) fail(78, `legacy approval needs ${missing.join(', ')}`)
    server = string(options.server, 'approval server')
    createTool = string(options.create_tool, 'approval create_tool')
    getTool = string(options.get_tool, 'approval get_tool')
    if (!options.request || typeof options.request !== 'object' || Array.isArray(options.request)) {
      fail(78, 'approval request must be an object')
    }
    requestJson = json(options.request, 'approval request')
    protocol = 'legacy'
  } else {
    server = s.config?.approval_server
    tool = s.config?.approval_tool
    if (typeof server !== 'string' || !server.trim() || typeof tool !== 'string' || !tool.trim()) {
      fail(78, 'approval needs approval_server and approval_tool in settings')
    }
    protocol = 'single'
  }
  const key = randomUUID()
  s.db.prepare(`
    INSERT INTO waits(key, kind, job_id, state, digest, summary, until, protocol, server, tool,
      create_tool, get_tool, request_json, poll_ms, timeout_ms, next_poll_at, created_at, updated_at)
    VALUES (?, 'approval', ?, 'waiting', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    key, jobId, digest, summary, until, protocol, server, tool,
    createTool, getTool, requestJson, pollMs, timeoutMs, now, now, now,
  )
  addNotice(s, key, summary)
  return { key, until }
}

export function send(s, chat, text, until, jobId = null) {
  const now = Date.now()
  chat = string(chat, 'chat')
  text = string(text, 'message text')
  until = deadline(until, now)
  if (jobId !== null) jobId = string(jobId, 'jobId')
  const key = randomUUID()
  s.db.prepare(`
    INSERT INTO waits(key, kind, job_id, chat, state, text, until, created_at, updated_at)
    VALUES (?, 'message', ?, ?, 'waiting', ?, ?, ?, ?)
  `).run(key, jobId, chat, text, until, now, now)
  return { key, until }
}

export function claim(s, chat, now = Date.now()) {
  chat = string(chat, 'chat')
  const row = s.db.transaction(() => {
    s.db.prepare(`
      UPDATE waits SET state = 'expired', lease = NULL, lease_until = NULL,
        last_error = 'message expired before delivery', completed_at = ?, updated_at = ?
      WHERE kind = 'message' AND chat = ? AND state IN ('waiting', 'claimed') AND until <= ?
    `).run(now, now, chat, now)
    s.db.prepare(`
      UPDATE waits SET state = 'waiting', lease = NULL, lease_until = NULL, updated_at = ?
      WHERE kind = 'message' AND chat = ? AND state = 'claimed' AND lease_until <= ? AND until > ?
    `).run(now, chat, now, now)
    const pending = s.db.prepare(`
      SELECT * FROM waits WHERE kind = 'message' AND chat = ? AND state = 'waiting' AND until > ?
      ORDER BY seq LIMIT 1
    `).get(chat, now)
    if (!pending) return null
    const lease = randomUUID()
    const leaseUntil = Math.min(now + LEASE_MS, pending.until)
    const update = s.db.prepare(`
      UPDATE waits SET state = 'claimed', lease = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
      WHERE seq = ? AND state = 'waiting'
    `).run(lease, leaseUntil, now, pending.seq)
    if (!changed(update)) return null
    return { ...pending, state: 'claimed', lease, lease_until: leaseUntil, attempts: pending.attempts + 1 }
  }).immediate()
  if (!row) fail(75, `no message waiting for chat ${chat}`)
  return {
    id: row.key,
    key: row.key,
    chat: row.chat,
    text: row.text,
    lease: row.lease,
    until: row.until,
    attempts: row.attempts,
    lease_until: row.lease_until,
    job_id: row.job_id,
  }
}

export function done(s, id, lease, result, now = Date.now()) {
  id = string(id, 'message id')
  lease = string(lease, 'lease')
  const resultJson = json(result, 'result')
  const row = s.db.transaction(() => {
    const existing = s.db.prepare(`SELECT * FROM waits WHERE key = ? AND kind = 'message'`).get(id)
    if (!existing) fail(78, `unknown message ${id}`)
    if (existing.state === 'done') fail(75, 'message is already done')
    if (existing.until <= now) fail(75, 'message expired before delivery')
    if (existing.state !== 'claimed' || existing.lease !== lease || !(existing.lease_until > now)) {
      fail(75, 'message lease is not active')
    }
    const update = s.db.prepare(`
      UPDATE waits SET state = 'done', result_json = ?, lease = NULL, lease_until = NULL,
        completed_at = ?, updated_at = ?
      WHERE seq = ? AND state = 'claimed' AND lease = ?
    `).run(resultJson, now, now, existing.seq, lease)
    if (!changed(update)) fail(75, 'message lease is not active')
    return { ...existing, state: 'done', result_json: resultJson, completed_at: now }
  }).immediate()
  return {
    id: row.key,
    key: row.key,
    chat: row.chat,
    text: row.text,
    state: 'done',
    result,
    until: row.until,
    completed_at: row.completed_at,
  }
}

function approvalOutput(row) {
  const response = stored(row.response_json)
  if (row.protocol === 'legacy') {
    return { status: 'approved', ask_id: row.ask_id, digest: row.digest, ask: response }
  }
  return { status: 'approved', decision: 'approved', digest: row.digest, response }
}

export function status(s, key, now = Date.now()) {
  if (typeof key !== 'string' || !key.trim() || key.includes('\0')) fail(2, `unknown wait ${JSON.stringify(key ?? null)}`)
  let row = s.db.prepare('SELECT * FROM waits WHERE key = ?').get(key)
  if (!row) fail(2, `unknown wait ${key}`)
  const live = row.state === 'waiting' || (row.kind === 'message' && row.state === 'claimed')
  if (live && row.until <= now) {
    const reason = row.kind === 'approval' ? 'approval expired before a yes was received' : 'message expired before delivery'
    const update = s.db.prepare(`
      UPDATE waits SET state = 'expired', lease = NULL, lease_until = NULL, check_until = NULL,
        last_error = ?, completed_at = ?, updated_at = ?
      WHERE seq = ? AND state IN ('waiting', 'claimed') AND until <= ?
    `).run(reason, now, now, row.seq, now)
    if (changed(update)) {
      row = { ...row, state: 'expired', completed_at: now }
      if (row.kind === 'approval') removeNotice(s, row.key)
    }
  }
  let state = row.state
  if (row.kind === 'message') {
    if (state === 'claimed') state = 'waiting'
    else if (state === 'done') state = 'approved'
  }
  let output = null
  if (row.kind === 'approval' && state === 'approved') output = approvalOutput(row)
  if (row.kind === 'message' && row.state === 'done') output = stored(row.result_json)
  return { state, output, until: row.until }
}

export function cancel(s, jobId) {
  jobId = string(jobId, 'jobId')
  const now = Date.now()
  const rows = s.db.transaction(() => {
    const open = s.db.prepare(`
      SELECT seq, key, kind FROM waits WHERE job_id = ? AND state IN ('waiting', 'claimed') ORDER BY seq
    `).all(jobId)
    for (const row of open) {
      s.db.prepare(`
        UPDATE waits SET state = 'expired', lease = NULL, lease_until = NULL, check_until = NULL,
          last_error = ?, completed_at = ?, updated_at = ?
        WHERE seq = ? AND state IN ('waiting', 'claimed')
      `).run(`cancelled because job ${jobId} was removed or replaced`, now, now, row.seq)
    }
    return open
  }).immediate()
  for (const row of rows) {
    if (row.kind === 'approval') removeNotice(s, row.key)
  }
  return rows.map(row => row.key)
}

function expireDue(s, now) {
  const ended = []
  const approvals = []
  s.db.transaction(() => {
    const due = s.db.prepare(`
      SELECT seq, key, kind FROM waits WHERE state IN ('waiting', 'claimed') AND until <= ? ORDER BY seq
    `).all(now)
    for (const row of due) {
      const reason = row.kind === 'approval' ? 'approval expired before a yes was received' : 'message expired before delivery'
      const update = s.db.prepare(`
        UPDATE waits SET state = 'expired', lease = NULL, lease_until = NULL, check_until = NULL,
          last_error = ?, completed_at = ?, updated_at = ?
        WHERE seq = ? AND state IN ('waiting', 'claimed') AND until <= ?
      `).run(reason, now, now, row.seq, now)
      if (!changed(update)) continue
      ended.push({ key: row.key, kind: row.kind, state: 'expired' })
      if (row.kind === 'approval') approvals.push(row.key)
    }
    s.db.prepare(`
      UPDATE waits SET state = 'waiting', lease = NULL, lease_until = NULL, updated_at = ?
      WHERE kind = 'message' AND state = 'claimed' AND lease_until <= ? AND until > ?
    `).run(now, now, now)
  }).immediate()
  for (const key of approvals) removeNotice(s, key)
  return ended
}

function claimChecks(s, now) {
  return s.db.transaction(() => {
    const due = s.db.prepare(`
      SELECT key, poll_ms, timeout_ms FROM waits
      WHERE kind = 'approval' AND state = 'waiting' AND until > ?
        AND next_poll_at IS NOT NULL AND next_poll_at <= ?
        AND (check_until IS NULL OR check_until <= ?)
      ORDER BY seq
    `).all(now, now, now)
    const keys = []
    for (const row of due) {
      if (checking.has(row.key)) continue
      const timeout = Number.isSafeInteger(row.timeout_ms) && row.timeout_ms > 0 ? row.timeout_ms : TIMEOUT_MS
      const poll = Number.isSafeInteger(row.poll_ms) && row.poll_ms > 0 ? row.poll_ms : POLL_MS
      const update = s.db.prepare(`
        UPDATE waits SET next_poll_at = ?, last_polled_at = ?, check_until = ?, updated_at = ?
        WHERE key = ? AND state = 'waiting' AND until > ?
          AND next_poll_at IS NOT NULL AND next_poll_at <= ?
          AND (check_until IS NULL OR check_until <= ?)
      `).run(now + poll, now, now + timeout + 5000, now, row.key, now, now, now)
      if (changed(update)) keys.push(row.key)
    }
    return keys
  }).immediate()
}

export async function poll(s, now = Date.now()) {
  const ended = expireDue(s, now)
  for (const key of claimChecks(s, now)) {
    const task = checkApproval(s, key)
      .catch(() => {})
      .finally(() => {
        checking.delete(key)
        try {
          s.db.prepare('UPDATE waits SET check_until = NULL WHERE key = ? AND check_until IS NOT NULL').run(key)
        } catch {}
      })
    checking.set(key, task)
  }
  return ended
}

async function checkApproval(s, key) {
  try {
    const row = s.db.prepare('SELECT * FROM waits WHERE key = ?').get(key)
    if (!row || row.kind !== 'approval' || row.state !== 'waiting') return
    if (Date.now() >= row.until) {
      expireApproval(s, key, Date.now(), 'approval expired before a yes was received')
      return
    }
    if (row.protocol === 'legacy') await checkLegacy(s, row)
    else await checkSingle(s, row)
  } catch (error) {
    recordError(s, key, brief(error))
  }
}

async function callServer(s, server, tool, args, timeoutMs) {
  let timer
  try {
    return await Promise.race([
      mcp.call(s.config, server, tool, args, timeoutMs),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(`${server} ${tool} timed out`), { code: 124 }))
        }, Math.min(timeoutMs + 100, 2_147_483_647))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function recordError(s, key, message) {
  try {
    s.db.prepare(`UPDATE waits SET last_error = ?, updated_at = ? WHERE key = ? AND state = 'waiting'`)
      .run(message, Date.now(), key)
  } catch {}
}

function clearError(s, key) {
  s.db.prepare(`UPDATE waits SET last_error = NULL, updated_at = ? WHERE key = ? AND state = 'waiting'`)
    .run(Date.now(), key)
}

function expireApproval(s, key, now, reason) {
  const update = s.db.prepare(`
    UPDATE waits SET state = 'expired', last_error = ?, check_until = NULL,
      completed_at = ?, updated_at = ?
    WHERE key = ? AND state = 'waiting'
  `).run(reason, now, now, key)
  if (changed(update)) removeNotice(s, key)
  return changed(update)
}

function applyDecision(s, key, state, response, now) {
  const update = s.db.prepare(`
    UPDATE waits SET state = ?, response_json = ?, last_error = NULL, check_until = NULL,
      completed_at = ?, updated_at = ?
    WHERE key = ? AND state = 'waiting' AND until > ?
  `).run(state, json(response, 'approval response'), now, now, key, now)
  if (changed(update)) {
    removeNotice(s, key)
    return true
  }
  const row = s.db.prepare('SELECT state, until FROM waits WHERE key = ?').get(key)
  if (row?.state === 'waiting' && row.until <= now) {
    expireApproval(s, key, now, 'approval expired before a yes was received')
  }
  return false
}

async function checkSingle(s, row) {
  const payload = {
    id: row.key,
    digest: row.digest,
    summary: row.summary,
    expires_at: new Date(row.until).toISOString(),
  }
  const response = await callServer(s, row.server, row.tool, payload, row.timeout_ms)
  const now = Date.now()
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error(`${row.server} ${row.tool} did not return an approval decision object`)
  }
  if (typeof response.digest !== 'string' || response.digest !== row.digest) {
    throw new Error(`approval digest mismatch from ${row.server}.${row.tool}`)
  }
  const decision = typeof response.decision === 'string' ? response.decision.toLowerCase() : ''
  if (decision === 'pending') {
    clearError(s, row.key)
    return
  }
  if (decision === 'approved' || decision === 'denied') {
    applyDecision(s, row.key, decision, response, now)
    return
  }
  throw new Error(`${row.server} ${row.tool} returned unknown approval decision ${JSON.stringify(response.decision ?? null)}`)
}

function extractAskId(value) {
  const seen = new Set()
  const walk = (node, depth) => {
    if (node === null || node === undefined || depth > 8) return null
    if (typeof node === 'string') {
      const match = /(?:^|[^A-Za-z0-9])((?:ask|int)_[A-Za-z0-9_-]+)/.exec(node)
      return match ? match[1] : null
    }
    if (typeof node !== 'object' || seen.has(node)) return null
    seen.add(node)
    if (!Array.isArray(node)) {
      if (node.ask && typeof node.ask === 'object') {
        const found = walk(node.ask, depth + 1)
        if (found) return found
      }
      if (typeof node.id === 'string' && node.id.trim()) return node.id
      if (typeof node.askId === 'string' && node.askId.trim()) return node.askId
    }
    for (const item of Array.isArray(node) ? node : Object.values(node)) {
      const found = walk(item, depth + 1)
      if (found) return found
    }
    return null
  }
  return walk(value, 0)
}

function extractAskObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.ask && typeof value.ask === 'object' && !Array.isArray(value.ask)) return value.ask
  if (typeof value.status === 'string' || typeof value.decision === 'string') return value
  if (Array.isArray(value.asks) && value.asks[0] && typeof value.asks[0] === 'object') return value.asks[0]
  return null
}

async function checkLegacy(s, row) {
  if (!row.ask_id) {
    const response = await callServer(s, row.server, row.create_tool, stored(row.request_json), row.timeout_ms)
    const askId = extractAskId(response)
    if (!askId) throw new Error(`${row.server} ${row.create_tool} did not return an ask id`)
    try {
      const update = s.db.prepare(`
        UPDATE waits SET ask_id = ?, last_error = NULL, updated_at = ? WHERE key = ? AND state = 'waiting' AND ask_id IS NULL
      `).run(askId, Date.now(), row.key)
      if (!changed(update)) throw new Error(`approval ${row.key} could not claim ask ${askId}`)
    } catch (error) {
      if (/unique/i.test(String(error?.message || ''))) {
        throw new Error(`ask id ${askId} is already attached to another approval`)
      }
      throw error
    }
    return
  }
  const response = await callServer(s, row.server, row.get_tool, { id: row.ask_id }, row.timeout_ms)
  const now = Date.now()
  const ask = extractAskObject(response)
  if (!ask) throw new Error(`${row.server} ${row.get_tool} did not return an ask object`)
  if (String(ask.id ?? '') !== String(row.ask_id)) {
    throw new Error(`${row.server} ${row.get_tool} returned ask ${JSON.stringify(ask.id ?? null)} for ${row.ask_id}`)
  }
  const returnedDigest = ask.digest !== undefined
    ? ask.digest
    : response && typeof response === 'object' && !Array.isArray(response) ? response.digest : undefined
  if (returnedDigest !== undefined && String(returnedDigest) !== String(row.digest)) {
    throw new Error(`approval digest mismatch from ${row.server}.${row.get_tool}`)
  }
  const state = String(ask.status ?? ask.decision ?? '').toLowerCase()
  if (['yes', 'approved', 'accepted'].includes(state)) {
    applyDecision(s, row.key, 'approved', ask, now)
    return
  }
  if (['no', 'denied', 'declined', 'rejected', 'cancelled', 'canceled'].includes(state)) {
    applyDecision(s, row.key, 'denied', ask, now)
    return
  }
  if (state === 'expired') {
    expireApproval(s, row.key, now, 'approval ask expired')
    return
  }
  if (['', 'open', 'pending', 'waiting', 'new'].includes(state)) {
    clearError(s, row.key)
    return
  }
  throw new Error(`approval status ${state || 'unknown'}`)
}
