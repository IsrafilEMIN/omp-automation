import { readdirSync } from 'node:fs'

const dir = import.meta.dir
const files = readdirSync(dir + '/kinds').filter(file => file.endsWith('.js')).sort()
const registry = files.map(file => {
  const name = file.slice(0, -3)
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw Error('Invalid step filename: ' + file)
  return `export * as ${name} from './kinds/${file}'\n`
}).join('')
await Bun.write(dir + '/registry.js', registry)
