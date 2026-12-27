import { expect, test } from 'bun:test'
import spec from '../spec/trigger.json'
import { next, validateTrigger } from '../trigger/index.js'

const now = Date.parse(spec.now)
for (const [name, trigger, due, last, end] of spec.cases) test(name, () => {
  expect(next(trigger, last ? Date.parse(last) : null, now, end)).toBe(due === null ? null : Date.parse(due))
})

function rejected(fn) {
  try { fn() } catch (error) {
    expect(error.code).toBe(spec.error)
    return
  }
  throw new Error('accepted invalid schedule')
}

for (const trigger of spec.invalid) test(`invalid ${JSON.stringify(trigger)}`, () => {
  rejected(() => validateTrigger(trigger))
})
for (const [trigger, end] of spec.rejected) test(`invalid first due ${trigger.at ?? end}`, () => {
  rejected(() => next(trigger, null, now, end))
})
