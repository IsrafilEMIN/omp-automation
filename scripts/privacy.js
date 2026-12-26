import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const patterns = [
  /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b(?!\.\d)/,
  /\b(?:[\da-f]{2}:){5}[\da-f]{2}\b/i,
  /\/(?:Users|home)\/[\w.-]+/,
  /[\w.+-]+@(?!\d+\.\d+\.\d+\b)[\w-]+(?:\.[\w-]+)*/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

const actionPin = /^(\s*(?:-\s*)?uses:\s*['"]?)[\w.-]+\/[\w./-]+@(?:[a-f0-9]{40}|[a-f0-9]{64})(?=['"\s]|$)/i

function scan(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (['.git', 'dist', '.example-data'].includes(path) || /^\.[a-f0-9-]+\.bun-build$/.test(path)) continue
    if (entry.isDirectory()) { scan(path); continue }
    if (!entry.isFile()) { process.exitCode = 1; continue }
    const lines = readFileSync(path, 'utf8').split('\n')
    const workflow = path.startsWith('.github/workflows/')
    for (const [i, line] of lines.entries()) {
      const text = workflow ? line.replace(actionPin, '$1') : line
      if (patterns.some(re => re.test(text))) {
        console.error(`${path}:${i + 1}`)
        process.exitCode = 1
      }
    }
  }
}
scan('.')
