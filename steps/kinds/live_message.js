import { fail } from '../../core.js'
import { duration, render, text } from '../data.js'
import * as waits from '../../waits/index.js'

export const keys = ['chat', 'text', 'expires_ms']
export function validate(step) {
  text(step.chat, 'chat')
  text(step.text, 'message text')
  duration(step.expires_ms, 'message expires_ms')
}
export function run(s, step, ctx) {
  const chat = render(step.chat, ctx)
  const message = render(step.text, ctx)
  if (typeof chat !== 'string' || !chat.trim()) fail(1, 'live_message chat rendered empty')
  if (typeof message !== 'string' || !message.trim()) fail(1, 'live_message text rendered empty')
  const until = new Date(Date.now() + (step.expires_ms ?? 300000)).toISOString()
  return waits.send(s, chat, message, until, ctx.run.workflow_id)
}
