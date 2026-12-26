import { createHash } from 'node:crypto'
import { fail } from '../../core.js'
import { canonical, source, text } from '../data.js'

export const keys = ['from', 'fields']
export function validate(step) {
  text(step.from, 'digest from')
  if (step.fields !== undefined && (!Array.isArray(step.fields) || step.fields.some(item => typeof item !== 'string'))) fail(78, 'digest fields must be strings')
}
export function run(s, step, ctx) {
  const value = source(ctx, step.from)
  let selected = value
  if (step.fields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(1, 'digest source must be an object for fields')
    selected = {}
    for (const key of step.fields) {
      if (!Object.hasOwn(value, key)) fail(1, 'digest missing field ' + key)
      selected[key] = value[key]
    }
  }
  const digest = createHash('sha256').update(canonical(selected)).digest('hex')
  return { output: { digest, fields: step.fields || null, value: selected } }
}
