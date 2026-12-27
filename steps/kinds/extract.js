import { fail } from '../../core.js'
import { path, source, text } from '../data.js'

export const keys = ['from', 'path', 'regex']
export function validate(step) {
  text(step.from, 'extract from')
  if (step.path !== undefined) text(step.path, 'extract path')
  if (step.regex !== undefined) text(step.regex, 'extract regex')
  if (step.path === undefined && step.regex === undefined) fail(78, 'extract needs path or regex')
  if (step.path === undefined) {
    try { new RegExp(step.regex) } catch { fail(78, 'extract regex is invalid') }
  }
}
export function run(s, step, ctx) {
  const value = source(ctx, step.from)
  if (step.path !== undefined) {
    const found = path(value, step.path)
    if (found === undefined) fail(1, 'extract path is missing: ' + step.path)
    return { output: found }
  }
  const found = new Set(), pattern = new RegExp(step.regex)
  const visit = (node, depth) => {
    if (depth > 8 || node == null) return undefined
    if (typeof node === 'string') return node.match(pattern)?.[0]
    if (typeof node !== 'object' || found.has(node)) return undefined
    found.add(node)
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      const match = visit(child, depth + 1)
      if (match !== undefined) return match
    }
  }
  const match = visit(value, 0)
  if (match === undefined) fail(1, 'extract did not match ' + step.regex)
  return { output: match }
}
