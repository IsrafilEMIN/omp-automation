import { test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const address = ['person', 'example.org'].join('@')
const scan = cwd => Bun.spawnSync([process.execPath, resolve(import.meta.dir, '../scripts/privacy.js')], {
  cwd, stdout: 'pipe', stderr: 'pipe',
})

test('privacy check reports a location without printing the email address', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'publication-'))
  try {
    const file = join(cwd, 'sample.txt')
    writeFileSync(file, 'public\n')
    expect(scan(cwd).exitCode).toBe(0)
    writeFileSync(file, `public\n${address}\n`)
    const result = scan(cwd)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString().trim()).toBe('sample.txt:2')
    expect(result.stdout.toString()).toBe('')
  } finally {
    rmSync(cwd, { recursive: true })
  }
})

test('privacy check allows a pinned action but rejects an email in its trailing comment', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'publication-'))
  try {
    const pin = ['actions/checkout', '11bd71901bbe5b1630ceea73d27597364c9af683'].join('@')
    const line = `      - uses: ${pin}`
    const file = join(cwd, '.github/workflows/check.yml')
    mkdirSync(join(cwd, '.github/workflows'), { recursive: true })
    writeFileSync(file, `${line}\n`)
    expect(scan(cwd).exitCode).toBe(0)
    writeFileSync(file, `${line} # ${address}\n`)
    const result = scan(cwd)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString().trim()).toBe('.github/workflows/check.yml:1')
    expect(result.stderr.toString()).not.toContain(address)
    expect(result.stdout.toString()).toBe('')
  } finally {
    rmSync(cwd, { recursive: true })
  }
})
