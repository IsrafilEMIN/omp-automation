import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import * as mcp from '../mcp/index.js'

const PROGRAM = 'omp-automation'
const FORMAT = 1
const LEVELS = ['info', 'warning', 'error']
const ALERT_TIMEOUT_MS = 10000
const ALERT_LEASE_MS = 20000
const FOLLOW_MS = 100

export function init(s) {
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS report_messages (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      action TEXT NOT NULL,
      since INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS report_alerts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL,
      event TEXT NOT NULL,
      text TEXT NOT NULL,
      action TEXT NOT NULL,
      since INTEGER NOT NULL,
      claimed_until INTEGER NOT NULL DEFAULT 0,
      claim_pid INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_alerts_pending ON report_alerts(claimed_until, seq);
  `)
}

function value(input) {
  return typeof input === 'string' ? input : input == null ? '' : String(input)
}

function alertEnabled(s) {
  return typeof s.config.alert === 'string' && s.config.alert.trim().length > 0
}

function enqueue(s, row, event) {
  if (!alertEnabled(s)) return
  s.db.prepare(
    'INSERT INTO report_alerts(message_id, event, text, action, since) VALUES (?, ?, ?, ?, ?)',
  ).run(row.id, event, row.text, row.action, row.since)
}

function insertNotice(s, id, text, action, now) {
  s.db.prepare('INSERT INTO report_messages(id, text, action, since) VALUES (?, ?, ?, ?)').run(id, text, action, now)
  enqueue(s, { id, text, action, since: now }, 'begin')
}

export function notice(s, id, text, action) {
  id = value(id)
  if (!id) throw new Error('notice id must not be empty')
  text = value(text)
  action = value(action)
  s.db.transaction(() => {
    const row = s.db.prepare('SELECT id, text, action, since FROM report_messages WHERE id = ?').get(id)
    if (!row) {
      insertNotice(s, id, text, action, Date.now())
      return
    }
    if (row.text !== text || row.action !== action) {
      s.db.prepare('UPDATE report_messages SET text = ?, action = ? WHERE id = ?').run(text, action, id)
    }
  }).immediate()
}

function removeRow(s, row) {
  s.db.prepare('DELETE FROM report_messages WHERE id = ?').run(row.id)
  enqueue(s, row, 'end')
}

export function clear(s, id) {
  id = value(id)
  s.db.transaction(() => {
    const row = s.db.prepare('SELECT id, text, action, since FROM report_messages WHERE id = ?').get(id)
    if (row) removeRow(s, row)
  }).immediate()
}

export function syncNotices(s, prefix, items) {
  prefix = value(prefix)
  if (!prefix) throw new Error('notice prefix must not be empty')
  if (!Array.isArray(items)) throw new Error('notice items must be an array')
  const wanted = new Map()
  for (const item of items) {
    const id = value(item?.id)
    if (!id.startsWith(prefix)) throw new Error(`notice id ${id} does not start with ${prefix}`)
    wanted.set(id, { id, text: value(item.text), action: value(item.do ?? item.action) })
  }
  s.db.transaction(() => {
    const now = Date.now()
    const rows = s.db.prepare('SELECT id, text, action, since FROM report_messages').all()
    const existing = new Map(rows.filter(row => row.id.startsWith(prefix)).map(row => [row.id, row]))
    for (const row of existing.values()) {
      if (!wanted.has(row.id)) removeRow(s, row)
    }
    for (const item of wanted.values()) {
      const row = existing.get(item.id)
      if (!row) {
        insertNotice(s, item.id, item.text, item.action, now)
      } else if (row.text !== item.text || row.action !== item.action) {
        s.db.prepare('UPDATE report_messages SET text = ?, action = ? WHERE id = ?').run(item.text, item.action, item.id)
      }
    }
  }).immediate()
}

function runAlertCommand(command, payload) {
  return new Promise(resolve => {
    let proc
    try {
      proc = Bun.spawn(['/bin/sh', '-c', command], {
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'ignore',
      })
    } catch {
      resolve(false)
      return
    }
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const timer = setTimeout(() => {
      try { proc.kill() } catch {}
      finish(false)
    }, ALERT_TIMEOUT_MS)
    ;(async () => {
      try { await proc.stdin.write(payload + '\n') } catch {}
      try { await proc.stdin.end() } catch {}
    })()
    Promise.resolve(proc.exited).then(code => finish(code === 0), () => finish(false))
  })
}

function alertPayload(row) {
  return JSON.stringify({
    format: FORMAT,
    program: PROGRAM,
    id: row.message_id,
    text: row.text,
    do: row.action,
    since: new Date(row.since).toISOString(),
    event: row.event,
  })
}

function ownerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function claimAlert(s) {
  return s.db.transaction(() => {
    const now = Date.now()
    const row = s.db.prepare(
      'SELECT seq, message_id, event, text, action, since, claimed_until, claim_pid FROM report_alerts ORDER BY seq LIMIT 1',
    ).get()
    if (!row) return null
    if (row.claimed_until > now && ownerAlive(row.claim_pid)) return null
    s.db.prepare('UPDATE report_alerts SET claimed_until = ?, claim_pid = ? WHERE seq = ?').run(now + ALERT_LEASE_MS, process.pid, row.seq)
    return row
  }).immediate()
}

function reconcileMcp(s) {
  try {
    const listed = mcp.expired(s.config)
    const names = [...new Set(Array.isArray(listed) ? listed.filter(name => typeof name === 'string') : [])].sort()
    syncNotices(s, 'mcp:', names.map(name => ({
      id: `mcp:${name}`,
      text: `MCP login expired for ${name}`,
      do: `run: omp-automation mcp-login ${name}`,
    })))
  } catch {}
}

export async function flush(s) {
  try {
    if (!alertEnabled(s)) return
    reconcileMcp(s)
    const command = s.config.alert
    for (;;) {
      let row
      try {
        row = claimAlert(s)
      } catch {
        break
      }
      if (!row) break
      let delivered = false
      try {
        delivered = await runAlertCommand(command, alertPayload(row))
      } catch {
        delivered = false
      }
      let saved = true
      try {
        if (delivered) s.db.prepare('DELETE FROM report_alerts WHERE seq = ?').run(row.seq)
        else s.db.prepare('UPDATE report_alerts SET claimed_until = 0, claim_pid = 0 WHERE seq = ?').run(row.seq)
      } catch {
        saved = false
      }
      if (!delivered || !saved) break
    }
  } catch {}
}

function iso(ms) {
  return new Date(ms).toISOString()
}

export function status(s) {
  const rows = s.db.prepare('SELECT id, text, action, since FROM report_messages ORDER BY since, id').all()
  const stored = new Map(rows.filter(row => row.id.startsWith('mcp:')).map(row => [row.id, row]))
  const messages = rows.filter(row => !row.id.startsWith('mcp:')).map(row => ({
    id: row.id,
    text: row.text,
    do: row.action,
    since: iso(row.since),
  }))
  let expired = []
  try {
    const listed = mcp.expired(s.config)
    if (Array.isArray(listed)) expired = [...new Set(listed.filter(name => typeof name === 'string'))].sort()
  } catch {}
  const now = Date.now()
  for (const name of expired) {
    const id = `mcp:${name}`
    const prior = stored.get(id)
    messages.push({
      id,
      text: prior?.text ?? `MCP login expired for ${name}`,
      do: prior?.action ?? `run: omp-automation mcp-login ${name}`,
      since: iso(prior?.since ?? now),
    })
  }
  messages.sort((a, b) => Date.parse(a.since) - Date.parse(b.since) || a.id.localeCompare(b.id))
  return {
    format: FORMAT,
    program: PROGRAM,
    state: messages.length ? 'attention' : 'ok',
    facts: [],
    messages,
  }
}

function logFile(s) {
  return join(s.config.data_dir, 'log.jsonl')
}

function logDays(s) {
  const days = Number(s.config.log_days)
  return Number.isFinite(days) && days > 0 ? days : 30
}

function cutoff(s, now = Date.now()) {
  return now - logDays(s) * 86400000
}

function parseEntry(line) {
  let raw
  try { raw = JSON.parse(line) } catch { return null }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (typeof raw.time !== 'string' || !Number.isFinite(Date.parse(raw.time))) return null
  return {
    format: FORMAT,
    time: raw.time,
    level: LEVELS.includes(raw.level) ? raw.level : 'info',
    run: value(raw.run),
    block: value(raw.block),
    text: value(raw.text),
  }
}

function writeEntry(level, run, block, text) {
  return {
    format: FORMAT,
    time: new Date().toISOString(),
    level: LEVELS.includes(level) ? level : 'info',
    run: value(run),
    block: value(block),
    text: value(text),
  }
}

function pruneLog(s, now = Date.now()) {
  const path = logFile(s)
  let fd
  try {
    fd = openSync(path, 'r')
  } catch {
    return
  }
  let first
  try {
    const size = fstatSync(fd).size
    if (!size) return
    const buf = Buffer.allocUnsafe(Math.min(size, 4096))
    const read = readSync(fd, buf, 0, buf.length, 0)
    const text = buf.toString('utf8', 0, read)
    const end = text.indexOf('\n')
    first = end >= 0 ? text.slice(0, end) : text
  } catch {
    return
  } finally {
    closeSync(fd)
  }
  const entry = parseEntry(first)
  if (!entry || Date.parse(entry.time) >= cutoff(s, now)) return
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return
  }
  const limit = cutoff(s, now)
  const kept = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const parsed = parseEntry(line)
    if (parsed && Date.parse(parsed.time) >= limit) kept.push(JSON.stringify(parsed))
  }
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 })
    renameSync(temporary, path)
  } catch {
    try { unlinkSync(temporary) } catch {}
  }
}

function ensureNewline(path) {
  let fd
  try { fd = openSync(path, 'r+') } catch { return }
  try {
    const size = fstatSync(fd).size
    if (!size) return
    const byte = Buffer.allocUnsafe(1)
    if (readSync(fd, byte, 0, 1, size - 1) === 1 && byte[0] !== 0x0a) writeSync(fd, '\n', size)
  } finally {
    closeSync(fd)
  }
}

export function log(s, level, run, block, text) {
  const entry = writeEntry(level, run, block, text)
  pruneLog(s)
  ensureNewline(logFile(s))
  appendFileSync(logFile(s), JSON.stringify(entry) + '\n', { mode: 0o600 })
}

function printEntry(entry, json) {
  if (json) {
    process.stdout.write(JSON.stringify(entry) + '\n')
    return
  }
  const line = `${entry.time} ${entry.level} ${entry.run || '-'} ${entry.block || '-'} ${entry.text.replace(/[\r\n]+/g, ' ')}`
  process.stdout.write(line + '\n')
}

function matchesRun(entry, run) {
  return run === undefined || run === null || entry.run === run
}

function snapshot(path, run, limit, keepLast) {
  let fd
  try { fd = openSync(path, 'r') } catch { return { entries: [], offset: 0, ino: null } }
  try {
    const st = fstatSync(fd)
    const decoder = new StringDecoder('utf8')
    const entries = []
    const take = line => {
      if (!line.trim()) return
      const entry = parseEntry(line)
      if (!entry || Date.parse(entry.time) < limit || !matchesRun(entry, run)) return
      entries.push(entry)
      if (keepLast && entries.length > keepLast) entries.shift()
    }
    let carry = ''
    let offset = 0
    while (offset < st.size) {
      const buf = Buffer.allocUnsafe(Math.min(st.size - offset, 65536))
      const count = readSync(fd, buf, 0, buf.length, offset)
      if (count <= 0) break
      offset += count
      carry += decoder.write(buf.subarray(0, count))
      let end
      while ((end = carry.indexOf('\n')) >= 0) {
        take(carry.slice(0, end))
        carry = carry.slice(end + 1)
      }
    }
    carry += decoder.end()
    if (carry.trim()) take(carry)
    return { entries, offset, ino: st.ino }
  } catch {
    return { entries: [], offset: 0, ino: null }
  } finally {
    closeSync(fd)
  }
}

function readChunk(path, offset) {
  let fd
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    const st = fstatSync(fd)
    if (offset > st.size) return { reset: true }
    const length = st.size - offset
    if (!length) return { reset: false, buf: Buffer.alloc(0), offset, ino: st.ino }
    const buf = Buffer.allocUnsafe(length)
    let read = 0
    while (read < length) {
      const count = readSync(fd, buf, read, length - read, offset + read)
      if (count <= 0) break
      read += count
    }
    return { reset: false, buf: buf.subarray(0, read), offset: offset + read, ino: st.ino }
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

export async function logs(s, options = {}) {
  const { last, run, follow = false, json = false } = options
  const signal = options.signal
  const path = logFile(s)
  pruneLog(s)
  const keepLast = Number.isSafeInteger(last) && last > 0 ? last : 0
  const snap = snapshot(path, run, cutoff(s), keepLast)
  for (const entry of snap.entries) printEntry(entry, json)
  if (!follow) return
  let offset = snap.offset
  let ino = snap.ino
  let carry = ''
  let decoder = new StringDecoder('utf8')
  while (!signal?.aborted) {
    await Bun.sleep(FOLLOW_MS)
    if (signal?.aborted) break
    let st
    try { st = statSync(path) } catch { offset = 0; ino = null; carry = ''; decoder = new StringDecoder('utf8'); continue }
    if (ino !== null && st.ino !== ino) { offset = 0; ino = st.ino; carry = ''; decoder = new StringDecoder('utf8') }
    else if (st.size < offset) { offset = 0; carry = ''; decoder = new StringDecoder('utf8') }
    if (st.size <= offset) continue
    const chunk = readChunk(path, offset)
    if (!chunk || chunk.reset) { offset = 0; carry = ''; decoder = new StringDecoder('utf8'); continue }
    offset = chunk.offset
    ino = chunk.ino
    carry += decoder.write(chunk.buf)
    const limit = cutoff(s)
    let end
    while ((end = carry.indexOf('\n')) >= 0) {
      const line = carry.slice(0, end)
      carry = carry.slice(end + 1)
      const entry = parseEntry(line)
      if (entry && Date.parse(entry.time) >= limit && matchesRun(entry, run)) printEntry(entry, json)
    }
  }
}

