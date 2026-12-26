import { fail, fields } from '../core.js'

const day = 86_400_000
const units = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
}

function duration(value) {
  const m = typeof value === 'string' && /^(\d+(?:\.\d+)?)\s*([a-z]+)$/i.exec(value.trim())
  const seconds = m ? Number(m[1]) * units[m[2].toLowerCase()] : value
  const ms = typeof seconds === 'number' && Math.round(seconds * 1000)
  if (!Number.isSafeInteger(ms) || ms <= 0) fail(78, 'trigger needs a positive interval in seconds or with a time unit')
  return ms
}

function clock(tz = 'UTC') {
  if (tz === 'UTC') return null
  if (typeof tz !== 'string' || /^[+-]/.test(tz)) fail(78, 'trigger.tz needs an IANA timezone')
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    })
  } catch {
    fail(78, `unknown trigger.tz ${tz}`)
  }
}

function local(ms, zone) {
  if (!zone) return ms
  const p = {}
  for (const { type, value } of zone.formatToParts(ms)) p[type] = Number(value)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
}

function instant(wall, zone) {
  if (!zone) return wall
  let guess = wall
  for (let i = 0; i < 4; i++) {
    const delta = wall - local(guess, zone)
    if (!delta) return guess
    guess += delta
  }
  return null
}

function timestamp(text, zone, label) {
  const m = typeof text === 'string' && /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)(:\d\d)?(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i.exec(text)
  if (!m || m[1].startsWith('0000') || (label === 'ends_at' && !m[5])) fail(78, `invalid ${label} timestamp`)
  const iso = `${m[1]}T${m[2]}${m[3] || ':00'}`
  const wall = Date.parse(iso + 'Z')
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== iso) fail(78, `invalid ${label} time`)
  const offset = m[5]?.toUpperCase().replace(/^([+-]\d\d)(\d\d)$/, '$1:$2')
  const ms = offset ? Date.parse(iso + offset) : instant(wall, zone)
  if (!Number.isFinite(ms)) fail(78, `${label} time does not exist in trigger.tz`)
  return ms + Number((m[4] || '').padEnd(3, '0').slice(0, 3))
}

function cronField(text, min, max) {
  const values = new Set()
  for (const part of text.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (!m) fail(78, `invalid cron field ${text}`)
    const start = Number(m[2] ?? min)
    const end = Number(m[3] ?? (m[4] || m[1] === '*' ? max : start))
    const step = Number(m[4] ?? 1)
    if (!step || start < min || end > max || start > end) fail(78, `invalid cron range or step ${part}`)
    for (let n = start; n <= end; n += step) values.add(max === 7 && n === 7 ? 0 : n)
  }
  return values
}

function cron(expr, zone) {
  const parts = typeof expr === 'string' && expr.trim().split(/\s+/)
  if (parts.length !== 5) fail(78, 'trigger.cron needs five fields')
  const [minute, hour, dom, month, dow] = parts
  const days = cronField(dom, 1, 31)
  const months = cronField(month, 1, 12)
  const weekdays = cronField(dow, 0, 7)
  const either = dom !== '*' && dow !== '*'
  if (!either && ![...months].some(m => Math.min(...days) <= new Date(Date.UTC(2000, m, 0)).getUTCDate())) {
    fail(78, 'trigger.cron has no calendar date')
  }
  const hours = [...cronField(hour, 0, 23)].sort((a, b) => a - b)
  const minutes = [...cronField(minute, 0, 59)].sort((a, b) => a - b)
  return after => {
    const start = local(after, zone)
    const midnight = Math.floor(start / day) * day
    for (let date = midnight; date <= midnight + 8 * 366 * day; date += day) {
      const d = new Date(date)
      if (!months.has(d.getUTCMonth() + 1)) continue
      const a = days.has(d.getUTCDate()), b = weekdays.has(d.getUTCDay())
      if (!(either ? a || b : a && b)) continue
      for (const h of hours) {
        if (date + (h + 1) * 3600000 <= start) continue
        for (const m of minutes) {
          const wall = date + (h * 60 + m) * 60000
          if (wall <= start) continue
          const ms = instant(wall, zone)
          if (ms !== null && ms > after) return ms
        }
      }
    }
    fail(78, 'trigger.cron has no occurrence in eight years')
  }
}

function parseTrigger(trigger, now) {
  const type = trigger?.type
  if (!['at', 'every', 'cron'].includes(type)) fail(78, 'trigger.type must be at, every or cron')
  fields(trigger, type === 'every' ? ['type', 'tz', 'every', 'interval'] : ['type', 'tz', type], 'trigger')
  const zone = clock(trigger.tz)
  if (type === 'cron') return cron(trigger.cron, zone)
  if (type === 'every') return duration(trigger.every ?? trigger.interval)
  const at = typeof trigger.at === 'string' ? trigger.at.trim() : trigger.at
  if (typeof at === 'number' || (typeof at === 'string' && /^\d+$/.test(at))) {
    const ms = Number(at) < 1e11 ? Number(at) * 1000 : Number(at)
    if (!Number.isSafeInteger(ms) || Math.abs(ms) > 8.64e15) fail(78, 'invalid at timestamp')
    return ms
  }
  const relative = typeof at === 'string' && /^in\s+(.+)$/i.exec(at)
  return relative ? now + duration(relative[1]) : timestamp(at, zone, 'at')
}

export function validateTrigger(trigger) {
  parseTrigger(trigger, 0)
}

export function next(trigger, last, now, end) {
  const plan = parseTrigger(trigger, now)
  const until = end === undefined ? Infinity : timestamp(end, null, 'ends_at')
  let due
  if (trigger.type === 'at') {
    if (last !== null) return null
    if (plan <= now) fail(78, 'trigger.at must be in the future')
    due = plan
  } else if (trigger.type === 'every') {
    const base = last ?? now
    due = base + Math.max(1, Math.floor((now - base) / plan) + 1) * plan
  } else {
    due = plan(Math.max(now, last ?? now))
  }
  if (!Number.isSafeInteger(due) || Math.abs(due) > 8.64e15) fail(78, 'trigger time out of range')
  return due > until ? null : due
}
