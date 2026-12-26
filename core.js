import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import settings from './spec/settings.json'
import { init as jobs } from './jobs/index.js'
import { init as waits } from './waits/index.js'
import { init as reports } from './reports/index.js'
import { init as engine } from './engine/index.js'

export function fail(code, detail) {
  throw Object.assign(new Error(detail), { code })
}

export function fields(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail(78, `${label} must be an object`)
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(78, `unknown ${label} field ${key}`)
  }
}

export function parse(text, label) {
  try {
    return Bun.YAML.parse(text)
  } catch (error) {
    const line = error.line || /line (\d+)/i.exec(error.message)?.[1] || 1
    fail(78, `${label} line ${line}: invalid YAML or JSON`)
  }
}

export function read(path) {
  try { return readFileSync(path, 'utf8') }
  catch { fail(78, `cannot read ${path}`) }
}

function canonical(path) {
  if (existsSync(path)) return realpathSync(path)
  return join(canonical(dirname(path)), basename(path))
}

export function configure(path) {
  if (!path) fail(78, 'missing --config FILE')
  const raw = parse(read(path), path)
  fields(raw, Object.keys(settings), 'settings')
  const config = {}
  for (const [name, [type, fallback]] of Object.entries(settings)) {
    const value = Object.hasOwn(raw, name) ? raw[name] : fallback
    if (value === undefined) continue
    const invalid = () => fail(78, `${name} must be ${type}`)
    const string = x => typeof x === 'string' && x.trim() && !x.includes('\0') ? x : invalid()
    const file = x => resolve(dirname(path), string(x).replace(/^~(?=\/|$)/, homedir()))
    switch (type) {
      case 'path': config[name] = file(value); break
      case 'paths': config[name] = Array.isArray(value) ? value.map(file) : invalid(); break
      case 'positive': config[name] = Number.isSafeInteger(value) && value > 0 ? value : invalid(); break
      case 'boolean': config[name] = typeof value === 'boolean' ? value : invalid(); break
      case 'string': config[name] = string(value); break
    }
  }
  config.agent_jobs_dir ??= join(config.data_dir, 'agent-jobs')
  config.mcp_auth_file ??= join(config.data_dir, 'mcp-auth.json')
  if (!!config.approval_server !== !!config.approval_tool) fail(78, 'set approval_server and approval_tool together')
  const writable = [config.data_dir, config.agent_jobs_dir].map(canonical)
  for (const dir of config.source_dirs.map(canonical)) {
    if (writable.some(w => w === dir || w.startsWith(dir + sep) || dir.startsWith(w + sep))) {
      fail(78, 'source_dirs must be separate from data_dir and agent_jobs_dir')
    }
  }
  return config
}

export function snapshot(config) {
  const file = join(config.data_dir, 'automation.sqlite')
  if (existsSync(file)) return { config, db: new Database(file, { readonly: true, strict: true }) }
  const s = { config, db: new Database(':memory:', { strict: true }) }
  reports(s)
  return s
}

export function open(config) {
  for (const dir of [config.data_dir, config.agent_jobs_dir]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new Database(join(config.data_dir, 'automation.sqlite'), { create: true, strict: true })
  try {
    db.exec('PRAGMA busy_timeout=500; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
    const s = { db, config }
    for (const init of [reports, waits, engine, jobs]) init(s)
    return s
  } catch (error) {
    db.close()
    throw error
  }
}
