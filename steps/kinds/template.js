import { fail } from '../../core.js'
import { render } from '../data.js'

export const keys = ['value']
export function validate(step) { if (!Object.hasOwn(step, 'value')) fail(78, 'template needs value') }
export function run(s, step, ctx) { return { output: render(step.value, ctx) } }
