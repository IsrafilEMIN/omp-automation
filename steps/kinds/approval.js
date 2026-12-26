import { fail } from '../../core.js'
import { duration, render, text } from '../data.js'
import * as waits from '../../waits/index.js'

export const keys = ['server', 'create_tool', 'get_tool', 'request', 'binding', 'summary', 'digest', 'expires_ms', 'poll_ms']
const legacyKeys = ['server', 'create_tool', 'get_tool', 'request', 'binding']
const hasLegacy = step => legacyKeys.some(key => step[key] !== undefined)

export function validate(step) {
  duration(step.expires_ms, 'approval expires_ms')
  if (step.poll_ms !== undefined && (!Number.isSafeInteger(step.poll_ms) || step.poll_ms < 1000)) fail(78, 'poll_ms must be at least 1000 ms')
  if (hasLegacy(step)) {
    if (step.summary !== undefined || step.digest !== undefined) fail(78, 'approval cannot mix legacy and current fields')
    if (step.request === undefined) fail(78, 'approval needs request')
    text(step.binding, 'approval binding')
    for (const key of ['server', 'create_tool', 'get_tool']) text(step[key], 'approval ' + key)
    return
  }
  text(step.summary, 'approval summary')
  text(step.digest, 'approval digest')
}

export function run(s, step, ctx, cwd, limit, source) {
  const until = new Date(Date.now() + (step.expires_ms ?? 86400000)).toISOString()
  if (hasLegacy(step)) {
    if (source !== 'config') fail(78, 'legacy approval is allowed only in config jobs')
    const request = render(step.request, ctx)
    if (!request || typeof request !== 'object' || Array.isArray(request)) fail(1, 'approval rendered a non-object request')
    const binding = render(step.binding, ctx)
    if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) fail(1, 'approval binding must resolve to a sha256 digest')
    const options = { server: step.server, create_tool: step.create_tool, get_tool: step.get_tool, request, timeout_ms: limit }
    const summary = typeof request.title === 'string' && request.title.trim() ? request.title : step.id
    if (step.poll_ms !== undefined) options.poll_ms = step.poll_ms
    return waits.approval(s, ctx.run.workflow_id, binding, summary, until, options)
  }
  const summary = render(step.summary, ctx)
  if (typeof summary !== 'string' || !summary.trim()) fail(1, 'approval summary rendered empty')
  const digest = render(step.digest, ctx)
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) fail(1, 'approval digest must resolve to a sha256 digest')
  const options = { timeout_ms: limit }
  if (step.poll_ms !== undefined) options.poll_ms = step.poll_ms
  return waits.approval(s, ctx.run.workflow_id, digest, summary, until, options)
}
