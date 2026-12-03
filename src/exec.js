/**
 * 进程调用封装。
 *
 * 为什么不用 `execFile` / `spawnSync` 的管道：DSH 的受限环境（以及部分企业策略）
 * 不允许子进程开管道，`stdio: 'pipe'` 会直接 EPERM。这里一律把 stdout/stderr
 * **重定向到临时文件**，读文件拿结果——在普通环境和受限环境里都能用。
 */
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 同步跑一个命令并把输出抓回来。
 * @param {string} command 可执行文件。
 * @param {string[]} [args] 参数。
 * @param {{ timeoutMs?: number, env?: Record<string, string | undefined>, cwd?: string }} [options] 选项。
 * @returns {{ status: number | null, stdout: string, stderr: string, error?: string }} 结果。
 */
export function capture(command, args = [], options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deepfish-exec-'))
  const outPath = join(dir, 'out.txt')
  const errPath = join(dir, 'err.txt')
  let outFd = null
  let errFd = null
  try {
    outFd = openSync(outPath, 'w')
    errFd = openSync(errPath, 'w')
    const result = spawnSync(command, args, {
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
      timeout: options.timeoutMs ?? 15000,
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    })
    closeSync(outFd)
    outFd = null
    closeSync(errFd)
    errFd = null
    const read = (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return ''
      }
    }
    return {
      status: result.status,
      stdout: read(outPath),
      stderr: read(errPath),
      ...(result.error ? { error: result.error.message } : {}),
    }
  } finally {
    if (outFd !== null) {
      try {
        closeSync(outFd)
      } catch { /* ignore */ }
    }
    if (errFd !== null) {
      try {
        closeSync(errFd)
      } catch { /* ignore */ }
    }
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch { /* ignore */ }
  }
}

/**
 * 前台跑一个命令（输出直接给用户看）：编译这类要看得见进度的场景用。
 * @param {string} command 可执行文件。
 * @param {string[]} [args] 参数。
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, shell?: boolean }} [options] 选项。
 * @returns {Promise<number | null>} 退出码。
 */
export function runInherit(command, args = [], options = {}) {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(command, args, {
        stdio: 'inherit',
        windowsHide: true,
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        shell: options.shell === true,
      })
    } catch {
      resolvePromise(-1)
      return
    }
    child.on('exit', (code) => resolvePromise(code))
    child.on('error', () => resolvePromise(-1))
  })
}
