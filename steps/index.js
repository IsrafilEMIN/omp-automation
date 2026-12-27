import { fail, fields } from '../core.js'
import { conditions, duration, passes } from './data.js'
import * as kinds from './registry.js'

export function validateStep(step) {
  if (typeof step?.type !== 'string' || !Object.hasOwn(kinds, step.type)) fail(78, 'unknown step type ' + JSON.stringify(step?.type))
  const kind = kinds[step.type]
  fields(step, ['id', 'type', 'when', 'timeout_ms', 'retry_on_crash', ...kind.keys], 'step')
  if (typeof step.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(step.id)) fail(78, 'invalid step id')
  kind.validate(step)
  duration(step.timeout_ms, 'timeout_ms')
  if (step.retry_on_crash !== undefined && !['safe', 'never'].includes(step.retry_on_crash)) fail(78, 'retry_on_crash must be safe or never')
  conditions(step.when)
  return kind
}

export function execute(s, step, ctx, cwd, timeoutMs, source) {
  const kind = validateStep(step)
  if (!passes(step.when, ctx)) return { skipped: true }
  const limit = timeoutMs ?? step.timeout_ms ?? kind.timeout ?? 60000
  duration(limit, 'timeout')
  return kind.run(s, step, ctx, cwd, limit, source)
}
