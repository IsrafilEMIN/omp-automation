import { fail } from '../../core.js'
import { render, text } from '../data.js'
import * as mcp from '../../mcp/index.js'

export const keys = ['server', 'tool', 'args']
export function validate(step) { text(step.server, 'mcp server'); text(step.tool, 'mcp tool') }
export async function run(s, step, ctx, cwd, limit) {
  const args = render(step.args ?? {}, ctx)
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail(78, 'mcp args must be an object')
  return { output: await mcp.call(s.config, step.server, step.tool, args, limit) }
}
