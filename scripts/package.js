import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { version } from '../package.json'

const file = `omp-automation-${version}-${process.platform}-${process.arch}.tar.gz`
execFileSync('tar', ['-czf', `dist/${file}`, 'LICENSE', 'README.md', 'omp', 'example-config.yml', 'examples', '-C', 'dist', 'omp-automation'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
const hash = createHash('sha256')
for await (const chunk of Bun.file(`dist/${file}`).stream()) hash.update(chunk)
const checksum = `${hash.digest('hex')}  ${file}\n`
await Bun.write(`dist/${file}.sha256`, checksum)
process.stdout.write(checksum)
