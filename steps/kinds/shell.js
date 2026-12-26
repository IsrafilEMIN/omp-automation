import { fail } from '../../core.js'
import { render, text } from '../data.js'
import { checkCommand, runChild } from '../process.js'

export const keys = ['command', 'cwd', 'env', 'stdin']
export const timeout = 300000
const blocked = new Set(['PATH', 'BASH_ENV', 'ENV', 'BASHOPTS', 'SHELLOPTS', 'NODE_OPTIONS', 'NODE_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'PYTHONPATH', 'PYTHONHOME',
  'PERL5OPT', 'RUBYOPT', 'IFS', 'CDPATH', 'GLOBIGNORE', 'PROMPT_COMMAND', 'AUTOMATION_INPUTS', '__PROTO__'])

export function validate(step) {
  checkCommand(step.command)
  if (step.cwd !== undefined) text(step.cwd, 'cwd')
  if (step.env === undefined) return
  if (!step.env || typeof step.env !== 'object' || Array.isArray(step.env)) fail(78, 'env must be an object')
  for (const key of Object.keys(step.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || blocked.has(key.toUpperCase())) fail(78, 'invalid env key ' + key)
  }
}

export async function run(s, step, ctx, cwd, limit) {
  const env = { ...process.env }
  for (const [key, value] of Object.entries(step.env ?? {})) {
    const item = render(value, ctx)
    if (item != null) env[key] = String(item)
  }
  if (ctx.inputs !== undefined) env.AUTOMATION_INPUTS = JSON.stringify(ctx.inputs)
  else delete env.AUTOMATION_INPUTS
  const stdin = render(step.stdin, ctx)
  const output = await runChild(['/bin/bash', '-c', step.command], step, ctx, cwd, limit, env,
    typeof stdin === 'string' ? stdin : JSON.stringify(stdin))
  try { return { output: JSON.parse(output) } } catch { return { output } }
}
