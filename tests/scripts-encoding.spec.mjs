/**
 * 脚本编码的回归测试。踩过的坑：
 *   · `.cmd` 里写中文 → cmd.exe 按 OEM 代码页解析 → 控制台全是乱码，甚至解析错；
 *   · `.ps1` 里写中文但没有 UTF-8 BOM → PowerShell 5.1 按 ANSI 读 → 语法错误。
 *
 * 所以这里硬性规定：
 *   1. 所有 `.cmd` / `.bat` 必须是**纯 ASCII**（中文交给 Node 输出）；
 *   2. 含非 ASCII 的 `.ps1` 必须带 UTF-8 BOM；
 *   · 顺带真的用 cmd 跑一次 `test.cmd --dry-run`，确认入口能跑通。
 */
import assert from 'node:assert/strict'
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')

/** 递归找某类后缀的文件。 */
function findFiles(dir, extensions, results = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return results
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'test-output') continue
      findFiles(full, extensions, results)
    } else if (extensions.includes(extname(entry.name).toLowerCase())) {
      results.push(full)
    }
  }
  return results
}

test('所有 .cmd/.bat 必须是纯 ASCII', () => {
  const files = findFiles(pluginRoot, ['.cmd', '.bat'])
  assert.ok(files.length >= 2, `应该有 test.cmd 和 setup.cmd，找到 ${files.length} 个`)
  const bad = []
  for (const file of files) {
    const bytes = readFileSync(file)
    const first = bytes.findIndex((byte) => byte > 127)
    if (first >= 0) {
      const line = bytes.subarray(0, first).toString('latin1').split(/\r?\n/).length
      bad.push(`${relative(pluginRoot, file)}（第一个非 ASCII 字节在第 ${line} 行）`)
    }
  }
  assert.deepEqual(bad, [], `这些脚本里有中文，cmd.exe 会乱码：\n${bad.join('\n')}`)
})

test('所有 .cmd/.bat 必须用 CRLF 换行', () => {
  const files = findFiles(pluginRoot, ['.cmd', '.bat'])
  const bad = []
  for (const file of files) {
    const bytes = readFileSync(file)
    const lf = bytes.filter((byte) => byte === 0x0a).length
    const crlf = bytes.reduce((count, byte, index) => (byte === 0x0a && bytes[index - 1] === 0x0d ? count + 1 : count), 0)
    if (lf !== crlf) bad.push(`${relative(pluginRoot, file)}（${lf - crlf} 个裸 LF）`)
  }
  assert.deepEqual(bad, [], `cmd.exe 只对 CRLF 老实：${bad.join(', ')}`)
})

test('含中文的 .ps1 必须带 UTF-8 BOM', () => {
  const files = findFiles(pluginRoot, ['.ps1'])
  const bad = []
  for (const file of files) {
    const bytes = readFileSync(file)
    const hasNonAscii = bytes.some((byte) => byte > 127)
    const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    if (hasNonAscii && !hasBom) bad.push(relative(pluginRoot, file))
  }
  assert.deepEqual(bad, [], `PowerShell 5.1 会把这些文件按 ANSI 读：${bad.join(', ')}`)
})

test('test.cmd --dry-run 能真的跑通', { skip: process.platform !== 'win32', timeout: 120000 }, () => {
  const work = mkdtempSync(join(tmpdir(), 'deepfish-cmd-'))
  const outFile = join(work, 'out.log')
  const errFile = join(work, 'err.log')
  const fs = { openSync, closeSync }
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')
  let result
  try {
    result = spawnSync('cmd.exe', ['/c', join(pluginRoot, 'test.cmd'), '--dry-run'], {
      cwd: pluginRoot,
      stdio: ['ignore', outFd, errFd],
      timeout: 90000,
      windowsHide: true,
      env: { ...process.env, DEEP_PET_NO_OPEN: '1' },
    })
  } finally {
    fs.closeSync(outFd)
    fs.closeSync(errFd)
  }
  try {
    const text = readFileSync(outFile, 'utf8') + readFileSync(errFile, 'utf8')
    assert.equal(result.status, 0, `退出码 ${result.status}：\n${text.slice(-800)}`)
    assert.match(text, /一键自测/, '应该看到自测标题（说明中文没乱码、入口跑通了）')
    assert.match(text, /--dry-run：不执行|不执行/)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
