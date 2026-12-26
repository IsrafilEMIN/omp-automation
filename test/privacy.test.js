import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('privacy check reports a location without printing the email address', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'publication-'))
  try {
    const address = ['person', 'example.org'].join('@')
    const scan = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, '../scripts/privacy.js')], {
      cwd, stdout: 'pipe', stderr: 'pipe',
    })
    const file = join(cwd, 'sample.txt')
    writeFileSync(file, 'public\n')
    expect(scan().exitCode).toBe(0)
    writeFileSync(file, `public\n${address}\n`)
    const result = scan()
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString().trim()).toBe('sample.txt:2')
    expect(result.stdout.toString()).toBe('')
  } finally {
    rmSync(cwd, { recursive: true })
  }
})
