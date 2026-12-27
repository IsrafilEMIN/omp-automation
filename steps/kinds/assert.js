import { fail } from '../../core.js'
import { conditions, passes } from '../data.js'

export const keys = ['condition', 'message']
export function validate(step) {
  conditions(step.condition, true)
  if (step.message !== undefined && typeof step.message !== 'string') fail(78, 'assert message must be text')
}
export function run(s, step, ctx) {
  if (!passes(step.condition, ctx)) fail(1, step.message || 'assertion failed in ' + step.id)
  return { output: { ok: true } }
}
