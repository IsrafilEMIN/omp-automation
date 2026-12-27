import { test, expect, afterAll } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as reports from '../reports/index.js'
import spec from '../spec/reports.json'

const root = mkdtempSync(join(tmpdir(), 'reports-'))
afterAll(() => rmSync(root, { recursive: true }))

const reportsUrl = pathToFileURL(resolve(import.meta.dir, '../reports/index.js')).href
const childScript = join(root, 'logs-child.mjs')
writeFileSync(childScript, `import * as reports from ${JSON.stringify(reportsUrl)}
const [dir, days, last, run, json, follow] = process.argv.slice(2)
await reports.logs(
  { config: { data_dir: dir, log_days: Number(days) } },
  {
    last: last ? Number(last) : undefined,
    run: run || undefined,
    json: json === '1',
    follow: follow === '1',
  },
)
`)

function setup(name, overrides = {}) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dbPath = join(dir, 'reports.sqlite')
  const db = new Database(dbPath, { create: true, strict: true })
  const config = {
    data_dir: dir,
    log_days: spec.log_days,
    mcp_auth_file: join(dir, 'absent-auth.json'),
    ...overrides,
  }
  const s = { db, config }
  reports.init(s)
  return { s, dir, config, dbPath }
}

function reopen(dbPath, config) {
  const s = { db: new Database(dbPath, { create: true, strict: true }), config }
  reports.init(s)
  return s
}

function quote(text) {
  return `'${text.replaceAll("'", "'\\''")}'`
}

function jsonLines(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function runLogs(dir, { last, run, json = false, follow = false } = {}) {
  const proc = Bun.spawnSync([
    process.execPath,
    childScript,
    dir,
    String(spec.log_days),
    last === undefined ? '' : String(last),
    run ?? '',
    json ? '1' : '0',
    follow ? '1' : '0',
  ], { stdout: 'pipe', stderr: 'pipe' })
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
  return proc.stdout.toString()
}

function lineReader(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const lines = []
  const waiters = []
  let buffer = ''
  ;(async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let end
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          if (waiters.length) waiters.shift()(line)
          else lines.push(line)
        }
      }
    } catch {}
  })()
  return {
    next(ms = 3000) {
      if (lines.length) return Promise.resolve(lines.shift())
      return new Promise((resolveLine, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for log line')), ms)
        waiters.push(line => {
          clearTimeout(timer)
          resolveLine(line)
        })
      })
    },
  }
}

function logRecord(entry, ageHours, now = Date.now()) {
  return {
    format: spec.format,
    time: new Date(now - ageHours * 3600000).toISOString(),
    level: entry.level,
    run: entry.run,
    block: entry.block,
    text: entry.text,
  }
}

test('notices persist and status reports local warnings', async () => {
  const { s, config, dbPath } = setup('notices')
  try {
    expect(reports.status(s)).toEqual({
      format: spec.format,
      program: spec.program,
      state: 'ok',
      facts: [],
      messages: [],
    })
    reports.notice(s, spec.notice.id, spec.notice.text, spec.notice.action)
    reports.notice(s, spec.notice.id, spec.notice.text, spec.notice.action)
    const before = reports.status(s)
    expect(before).toMatchObject({ format: spec.format, program: spec.program, state: 'attention' })
    expect(before.messages).toHaveLength(1)
    const message = before.messages[0]
    expect(message).toMatchObject({ id: spec.notice.id, text: spec.notice.text, do: spec.notice.action })
    expect(Number.isFinite(Date.parse(message.since))).toBe(true)
    await Bun.sleep(5)
    reports.notice(s, spec.notice.id, spec.notice.text, spec.notice.action)
    expect(reports.status(s).messages[0].since).toBe(message.since)
    s.db.close()
    const again = reopen(dbPath, config)
    try {
      expect(reports.status(again).messages).toEqual([message])
      reports.clear(again, spec.notice.id)
      reports.clear(again, spec.notice.id)
      expect(reports.status(again)).toEqual({
        format: spec.format,
        program: spec.program,
        state: 'ok',
        facts: [],
        messages: [],
      })
    } finally {
      again.db.close()
    }
  } finally {
    try { s.db.close() } catch {}
  }
})

test('alerts retry after failure, persist, and fire once per event', async () => {
  const { s, dir, config, dbPath } = setup('alerts')
  const out = join(dir, 'alerts.out')
  const script = join(dir, 'alert.sh')
  writeFileSync(script, `#!/bin/sh
if [ ! -f "$1.fail" ]; then
  : > "$1.fail"
  exit ${spec.alert.retry_exit}
fi
cat >> "$1"
`, { mode: 0o700 })
  config.alert = `sh ${quote(script)} ${quote(out)}`
  reports.notice(s, spec.notice.id, spec.notice.text, spec.notice.action)
  const since = reports.status(s).messages[0].since
  await reports.flush(s)
  expect(existsSync(out)).toBe(false)
  s.db.close()
  const message = {
    id: spec.notice.id,
    text: spec.notice.text,
    do: spec.notice.action,
    since,
  }
  const event = name => ({ format: spec.format, program: spec.program, ...message, event: name })
  const again = reopen(dbPath, config)
  try {
    await reports.flush(again)
    expect(jsonLines(out)).toEqual([event(spec.alert.begin_event)])
    await reports.flush(again)
    expect(jsonLines(out)).toEqual([event(spec.alert.begin_event)])
    reports.clear(again, spec.notice.id)
    await reports.flush(again)
    expect(jsonLines(out)).toEqual([event(spec.alert.begin_event), event(spec.alert.end_event)])
    await reports.flush(again)
    expect(jsonLines(out)).toHaveLength(2)
  } finally {
    again.db.close()
  }
})

test('logs retain recent records and filter by run and last', () => {
  const { s, dir } = setup('logs')
  try {
    const now = Date.now()
    const seeded = spec.log.entries.map(entry => logRecord(entry, entry.age_hours, now))
    writeFileSync(join(dir, 'log.jsonl'), seeded.map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 })
    const follow = spec.log.follow
    reports.log(s, follow.level, follow.run, follow.block, follow.text)
    const kept = jsonLines(join(dir, 'log.jsonl'))
    expect(kept.map(entry => entry.text)).toEqual([
      ...spec.log.entries.slice(1).map(entry => entry.text),
      follow.text,
    ])
    const all = jsonLinesFrom(runLogs(dir, { json: true }))
    expect(all.map(entry => entry.text)).toEqual([
      ...spec.log.entries.slice(1).map(entry => entry.text),
      follow.text,
    ])
    expect(all.at(-1)).toMatchObject({
      format: spec.format,
      level: follow.level,
      run: follow.run,
      block: follow.block,
      text: follow.text,
    })
    const filtered = jsonLinesFrom(runLogs(dir, { run: spec.log.run_filter.run, json: true }))
    expect(filtered.map(entry => entry.text)).toEqual(spec.log.run_filter.texts)
    const last = jsonLinesFrom(runLogs(dir, { last: spec.log.last.count, json: true }))
    expect(last.map(entry => entry.text)).toEqual(spec.log.last.texts)
    const plain = runLogs(dir, { last: 1 }).trim().split('\n')
    expect(plain).toHaveLength(1)
    for (const part of [follow.level, follow.run, follow.block, follow.text]) {
      expect(plain[0]).toContain(part)
    }
  } finally {
    s.db.close()
  }
})

test('log follow streams records appended after the initial read', async () => {
  const { s, dir } = setup('follow')
  let proc
  try {
    const seedEntry = spec.log.entries[1]
    writeFileSync(
      join(dir, 'log.jsonl'),
      JSON.stringify(logRecord(seedEntry, seedEntry.age_hours)) + '\n',
      { mode: 0o600 },
    )
    proc = Bun.spawn([
      process.execPath,
      childScript,
      dir,
      String(spec.log_days),
      '',
      '',
      '1',
      '1',
    ], { stdout: 'pipe', stderr: 'pipe' })
    const lines = lineReader(proc.stdout)
    const initial = JSON.parse(await lines.next(2000))
    expect(initial.text).toBe(seedEntry.text)
    const follow = spec.log.follow
    reports.log(s, follow.level, follow.run, follow.block, follow.text)
    const appended = JSON.parse(await lines.next(2000))
    expect(appended).toMatchObject({
      format: spec.format,
      level: follow.level,
      run: follow.run,
      block: follow.block,
      text: follow.text,
    })
    expect(Number.isFinite(Date.parse(appended.time))).toBe(true)
    expect(proc.exitCode).toBeNull()
  } finally {
    if (proc && proc.exitCode === null) proc.kill()
    if (proc) await proc.exited
    s.db.close()
  }
})

test('syncNotices reconciles only its prefix and preserves unchanged notices', async () => {
  const { s } = setup('sync')
  try {
    reports.notice(s, 'other:1', 'keep', 'act')
    reports.syncNotices(s, 'job:', [
      { id: 'job:a', text: 'bad a', do: 'fix a' },
      { id: 'job:b', text: 'bad b', do: 'fix b' },
    ])
    const since = reports.status(s).messages.find(message => message.id === 'job:b').since
    await Bun.sleep(5)
    reports.syncNotices(s, 'job:', [
      { id: 'job:b', text: 'bad b', do: 'fix b' },
      { id: 'job:c', text: 'bad c', do: 'fix c' },
    ])
    const messages = Object.fromEntries(reports.status(s).messages.map(message => [message.id, message]))
    expect(Object.keys(messages).sort()).toEqual(['job:b', 'job:c', 'other:1'])
    expect(messages['job:b']).toMatchObject({ text: 'bad b', do: 'fix b', since })
    expect(messages['job:c']).toMatchObject({ text: 'bad c', do: 'fix c' })
    expect(messages['other:1']).toMatchObject({ text: 'keep', do: 'act' })
  } finally {
    s.db.close()
  }
})

test('status stays local, fast, and does not run alerts', () => {
  const { s, dir, config } = setup('status')
  try {
    const marker = join(dir, 'alert-called')
    const script = join(dir, 'mark.sh')
    writeFileSync(script, '#!/bin/sh\n: > "$1"\n', { mode: 0o700 })
    config.alert = `sh ${quote(script)} ${quote(marker)}`
    for (let i = 0; i < 50; i++) reports.notice(s, `approval:${i}`, `waiting ${i}`, 'answer on phone')
    const started = performance.now()
    const result = reports.status(s)
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(1000)
    expect(result.state).toBe('attention')
    expect(result.messages).toHaveLength(50)
    expect(existsSync(marker)).toBe(false)
  } finally {
    s.db.close()
  }
})

function jsonLinesFrom(text) {
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
}
