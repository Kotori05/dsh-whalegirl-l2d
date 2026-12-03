/**
 * Cross-platform test discovery for the repository's *.spec.mjs and *.test.mjs files.
 * Node's default `node --test` discovery does not consistently include the historical
 * `.spec.mjs` naming used by this project, especially on Windows portable installs.
 */
import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve('tests')
const files = []

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      walk(full)
      continue
    }
    if (/\.(?:spec|test)\.mjs$/i.test(entry.name)) files.push(full)
  }
}

walk(root)
files.sort()

if (!files.length) {
  process.stderr.write('没有找到 tests/**/*.spec.mjs 或 tests/**/*.test.mjs\n')
  process.exit(2)
}

process.stdout.write(`DeepFish test runner: ${files.length} 个测试文件\n`)
const result = spawnSync(process.execPath, ['--test', ...files], {
  stdio: 'inherit',
  cwd: process.cwd(),
  windowsHide: true,
})
if (result.error) {
  process.stderr.write(`${result.error.stack || result.error}\n`)
  process.exit(1)
}
process.exit(result.status ?? 1)
