/**
 * 诊断：把「现在到底是什么状态」一次性摊开，写到数据目录里。
 *
 * 任务书 §6.4/§8.1 要求「运行状态、错误信息和诊断入口」可见；托盘菜单里的
 * 「诊断」和 README 的排查步骤都走这里。内容里不含 token、记忆和用户隐私
 * （logging.redact 会把敏感键名替换掉）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dirSize } from './data-migration.js'
import { redact } from './logging.js'
import { capture } from './exec.js'

/**
 * 探测当前进程的完整性级别。
 *
 * **这是最容易踩的坑**：如果 DSH（或启动它的终端）跑在低完整性
 * （Low Mandatory Level / 沙箱工作区）里，Electron 和 Chromium 会直接崩
 * ——不加 `--no-sandbox` 是 STATUS_BREAKPOINT，加了是 ACCESS_VIOLATION。
 *
 * 用 `whoami /groups` 的输出判定：S-1-16-4096 低 / 8192 中 / 12288 高 / 16384 系统。
 * @returns {{ level: string | null, sid: string | null, low: boolean, error?: string }} 结果。
 */
export function detectIntegrity() {
  try {
    const result = capture('whoami.exe', ['/groups'], { timeoutMs: 5000 })
    if (result.error) return { level: null, sid: null, low: false, error: result.error }
    const text = `${result.stdout}\n${result.stderr}`
    const table = {
      'S-1-16-4096': 'low',
      'S-1-16-8192': 'medium',
      'S-1-16-8448': 'medium-plus',
      'S-1-16-12288': 'high',
      'S-1-16-16384': 'system',
      'S-1-16-20480': 'protected',
    }
    // whoami 的输出顺序和本地化都不固定，直接找 SID
    let sid = null
    for (const key of Object.keys(table)) {
      if (text.includes(key)) {
        sid = key
        break
      }
    }
    if (!sid) {
      const match = /S-1-16-\d+/.exec(text)
      sid = match ? match[0] : null
    }
    return { level: sid ? (table[sid] ?? 'unknown') : null, sid, low: sid === 'S-1-16-4096' }
  } catch (error) {
    return { level: null, sid: null, low: false, error: error?.message ?? String(error) }
  }
}

/**
 * 收集一份诊断快照。
 * @param {{
 *   supervisor: any,
 *   backend: any,
 *   bridge: any,
 *   server: any,
 *   config: any,
 *   dirs: any,
 *   pluginRoot: string,
 *   toolCount: number,
 *   log: any,
 * }} parts 各子系统。
 * @returns {Record<string, any>} 快照。
 */
export function collect(parts) {
  const { supervisor, backend, bridge, server, config, dirs } = parts
  return {
    at: new Date().toISOString(),
    host: {
      pid: process.pid,
      node: process.versions.node,
      electron: process.versions.electron ?? null,
      platform: process.platform,
      arch: process.arch,
      dshHome: dirs.dshHome,
      dshProfile: process.env.DSH_PROFILE ?? null,
      pluginRoot: parts.pluginRoot,
    },
    paths: {
      data: dirs.data,
      runtime: dirs.runtime,
      deepfish: dirs.deepfish,
      logs: dirs.logs,
      electron: dirs.electron,
      dataBytes: dirSize(dirs.data),
      runtimeBytes: dirSize(dirs.deepfish),
    },
    config: redact(config),
    integrity: detectIntegrity(),
    runtime: supervisor ? supervisor.state : null,
    backend: backend ? backend.stats() : null,
    events: bridge ? bridge.stats() : null,
    control: server ? server.diagnostics() : null,
    tools: parts.toolCount,
    logs: parts.log ? parts.log.recent(60) : [],
  }
}

/**
 * 写诊断报告文件。
 * @param {any} snapshot 快照。
 * @param {{ dirs: any, log: any }} options 参数。
 * @returns {string} 报告路径。
 */
export function writeReport(snapshot, options) {
  mkdirSync(options.dirs.data, { recursive: true })
  const path = join(options.dirs.data, `diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  writeFileSync(path, JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
  options.log?.info?.('诊断报告已写入', path)
  return path
}

/**
 * 人话版摘要（给托盘气泡/设置页用）。
 * @param {Record<string, any>} snapshot 快照。
 * @returns {string} 摘要。
 */
export function summarize(snapshot) {
  const runtime = snapshot.runtime ?? {}
  const lines = []
  lines.push(`状态：${runtime.phase ?? '未知'}（${runtime.mode ?? '—'}）`)
  if (runtime.progress?.phase && runtime.progress.phase !== 'idle') {
    lines.push(`进度：${runtime.progress.phase}${runtime.progress.percent !== undefined ? ' ' + runtime.progress.percent + '%' : ''} ${runtime.progress.detail ?? ''}`.trim())
  }
  lines.push(`Electron：${runtime.electron?.running ? `运行中 pid=${runtime.electron.pid}` : '没在跑'}${runtime.electron?.ready ? '（已握手）' : ''}`)
  const frames = runtime.frames ?? {}
  lines.push(`帧：${frames.published ?? 0} 帧，${frames.size ? `${frames.size.width}×${frames.size.height}` : '还没有画面'}`)
  lines.push(`运行时：${runtime.runtime?.running ? `运行中 pid=${runtime.runtime.pid}` : '没在跑'}`)
  lines.push(`工具：${snapshot.tools ?? 0} 个`)
  if (runtime.lastError) lines.push(`最后错误：${runtime.lastError}`)
  if (snapshot.integrity?.low) {
    lines.push('完整性：Low Mandatory Level —— Electron 在这种令牌下起不来，见 README「沙箱/低完整性」一节')
  }
  return lines.join('\n')
}
