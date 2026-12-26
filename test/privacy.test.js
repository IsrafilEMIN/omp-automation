import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('private word gate reports a location but not the word', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'publication-'))
  try {
    const word = 'private-example-phrase'
    const scan = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, '../scripts/privacy.js'), '--require-words'], {
      cwd, env: { PRIVATE_WORDS: word }, stdout: 'pipe', stderr: 'pipe',
    })
    const file = join(cwd, 'sample.txt')
    writeFileSync(file, 'public\n')
    expect(scan().exitCode).toBe(0)
    writeFileSync(file, `public\n${word.toUpperCase()}\n`)
    const result = scan()
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString().trim()).toBe('sample.txt:2')
    expect(result.stdout.toString()).toBe('')
  } finally {
    rmSync(cwd, { recursive: true })
  }
})
