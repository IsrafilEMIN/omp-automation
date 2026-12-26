import { fail } from '../../core.js'
import { render } from '../data.js'

export const keys = ['key', 'value']
export function validate(step) {
  if (step.key !== undefined && (typeof step.key !== 'string' || !step.key.trim())) fail(78, 'set key must be non-empty text')
  if (!Object.hasOwn(step, 'value')) fail(78, 'set needs value')
}
export function run(s, step, ctx) {
  const value = render(step.value, ctx)
  ctx.memory ??= {}
  ctx.memory[step.key ?? step.id] = value
  return { output: value }
}
