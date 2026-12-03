/**
 * 日志：轮转文件 + 控制台前缀。**绝不要**把 API token、记忆内容写进来。
 *
 * 现有 DeepFish 用 errors.log（1.5MB 后丢前一半）；这里沿用同样的思路，
 * 但按 DSH_HOME 分目录，并且显式过滤已知敏感字段名。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 1_500_000
const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 }

/** 敏感键名：出现在对象里时替换成 ***。 */
const SECRET_KEYS = /^(token|apiKey|api_key|password|secret|authorization|ticket|serviceToken)$/i

/**
 * 把任意值变成可安全落盘的一行。
 * @param {unknown} value 任意值。
 * @returns {unknown} 递归脱敏后的值。
 */
export function redact(value, seen = new WeakSet(), depth = 0) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value
  if (depth >= 12) return '[MaxDepth]'
  if (seen.has(value)) return '[Circular]'
  seen.add(value)

  if (Array.isArray(value)) {
    return value.map((item) => redact(item, seen, depth + 1))
  }

  const out = {}
  let entries = []
  try {
    entries = Object.entries(value)
  } catch {
    return '[Uninspectable]'
  }
  for (const [key, item] of entries) {
    try {
      out[key] = SECRET_KEYS.test(key) ? '***' : redact(item, seen, depth + 1)
    } catch {
      out[key] = '[Uninspectable]'
    }
  }
  return out
}

/**
 * 建一个 logger。
 * @param {{ dir: string, file?: string, level?: string, console?: boolean, tag?: string, maxBytes?: number }} options 配置。
 * @returns {{ error: Function, warn: Function, info: Function, debug: Function, enabled: Function, path: string, recent: (n?: number) => string[] }} logger。
 */
export function createLogger(options) {
  const dir = options.dir
  const file = join(dir, options.file ?? 'plugin.log')
  const level = LEVELS[options.level ?? 'info'] ?? LEVELS.info
  const maxBytes = options.maxBytes ?? MAX_BYTES
  const tag = options.tag ?? 'deepfish'
  const toConsole = options.console ?? true
  let broken = false
  let writes = 0

  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    broken = true
  }

  function rotateIfNeeded() {
    if (++writes % 100 !== 0) return
    try {
      if (statSync(file).size < maxBytes) return
      const lines = readFileSync(file, 'utf8').split(/\r?\n/)
      writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n'), 'utf8')
    } catch { /* 吞掉：日志不能影响主流程 */ }
  }

  function write(levelName, args) {
    if ((LEVELS[levelName] ?? 9) > level) return
    const message = args
      .map((item) => {
        if (typeof item === 'string') return item
        try {
          const encoded = JSON.stringify(redact(item))
          return encoded === undefined ? String(item) : encoded
        } catch {
          try { return String(item) } catch { return '[Unprintable]' }
        }
      })
      .join(' ')
    const line = `${new Date().toISOString()} ${levelName.toUpperCase().padEnd(5)} ${message}`
    if (toConsole) {
      const sink = levelName === 'error' ? console.error : levelName === 'warn' ? console.warn : console.log
      sink(`[${tag}] ${line}`)
    }
    if (broken) return
    try {
      appendFileSync(file, line + '\n', 'utf8')
      rotateIfNeeded()
    } catch {
      broken = true
    }
  }

  return {
    path: file,
    error: (...args) => write('error', args),
    warn: (...args) => write('warn', args),
    info: (...args) => write('info', args),
    debug: (...args) => write('debug', args),
    enabled: (name) => (LEVELS[name] ?? 9) <= level,
    /**
     * 最近 N 行，给诊断页用。
     * @param {number} [n] 行数。
     * @returns {string[]} 行。
     */
    recent(n = 40) {
      if (!existsSync(file)) return []
      try {
        return readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-n)
      } catch {
        return []
      }
    },
  }
}
