import { fail, fields } from '../core.js'

export function text(value, label, code = 78) {
  if (typeof value !== 'string' || !value.trim()) fail(code, label + ' needs text')
  return value
}

export function duration(value, label, min = 1) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) fail(78, label + ' must be at least ' + min + ' ms')
}

export function path(value, name) {
  for (const key of name.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)) {
    if (value == null || !Object.hasOwn(value, key)) return undefined
    value = value[key]
  }
  return value
}

export function source(ctx, from) {
  const value = path(ctx.steps, from.replace(/^steps\./, ''))
  if (value === undefined) fail(1, 'missing step output ' + from)
  return value
}

function reference(name, ctx) {
  const key = name.trim()
  if (key === 'config') return null
  if (key.startsWith('config.')) fail(1, 'config value ' + key + ' is not available')
  return path(ctx, key)
}

export function render(value, ctx) {
  if (Array.isArray(value)) return value.map(item => render(item, ctx))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, ctx)]))
  if (typeof value !== 'string') return value
  const whole = value.match(/^\{\{([^{}]+)\}\}$/)
  if (whole) return reference(whole[1], ctx)
  return value.replace(/\{\{([^{}]+)\}\}/g, (_, name) => {
    const item = reference(name, ctx) ?? ''
    return typeof item === 'object' ? JSON.stringify(item) : String(item)
  })
}

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item ?? null)).join(',') + ']'
  return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
    .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
}

const equal = (a, b) => canonical(a) === canonical(b)
const ops = {
  truthy: a => !!a, falsy: a => !a, eq: equal, ne: (a, b) => !equal(a, b),
  contains: (a, b) => typeof a === 'string' ? a.includes(String(b ?? '')) : Array.isArray(a) && a.some(item => equal(item, b)),
  startsWith: (a, b) => typeof a === 'string' && a.startsWith(String(b ?? '')),
  matches(a, b) {
    try { return new RegExp(String(b ?? '')).test(String(a ?? '')) } catch { return false }
  },
  lengthEq: (a, b) => a?.length === Number(b),
  lengthLte: (a, b) => typeof a?.length === 'number' && a.length <= Number(b),
  lengthGte: (a, b) => typeof a?.length === 'number' && a.length >= Number(b),
  gt: (a, b) => Number(a) > Number(b), gte: (a, b) => Number(a) >= Number(b),
  lt: (a, b) => Number(a) < Number(b), lte: (a, b) => Number(a) <= Number(b),
}

const list = value => value == null ? [] : Array.isArray(value) ? value : [value]
export function conditions(value, required = false) {
  const entries = list(value)
  if (required && !entries.length) fail(78, 'assert needs condition')
  for (const entry of entries) {
    fields(entry, ['path', 'op', 'value'], 'condition')
    text(entry.path, 'condition.path')
    if (entry.op !== undefined && (typeof entry.op !== 'string' || !Object.hasOwn(ops, entry.op))) fail(78, 'invalid condition.op ' + entry.op)
  }
}

export function passes(value, ctx) {
  return list(value).every(({ path: name, op = 'truthy', value }) => ops[op](path(ctx, name), render(value, ctx)))
}
