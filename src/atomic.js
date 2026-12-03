/**
 * 原子写 + 备份工具。
 *
 * 需求来自任务书 §8.3：配置写入采用临时文件 + 原子替换；迁移前备份原文件；
 * 迁移失败不删除旧数据。Windows 上 `rename` 到已存在的文件会失败，所以用
 * write-temp → rename-with-retry，必要时先删目标（rename 之后单步完成）。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 原子写入 UTF-8 文本。
 * @param {string} path 目标文件。
 * @param {string} text 内容。
 */
export function writeFileAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temp, text, 'utf8')
  try {
    renameSync(temp, path)
  } catch {
    // Windows：目标被占用或已存在且不允许多次覆盖时，退一步先删再改名。
    try {
      rmSync(path, { force: true })
    } catch { /* ignore */ }
    renameSync(temp, path)
  }
}

/**
 * 原子写 JSON。
 * @param {string} path 目标文件。
 * @param {unknown} value 任意可序列化值。
 */
export function writeJsonAtomic(path, value) {
  writeFileAtomic(path, JSON.stringify(value, null, 2) + '\n')
}

/**
 * 读 JSON；文件不存在或坏了返回 fallback（坏文件先备份成 .bad）。
 * @param {string} path 文件。
 * @param {unknown} fallback 兜底值。
 * @returns {unknown} 解析结果。
 */
export function readJsonSafe(path, fallback = undefined) {
  if (!existsSync(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    try {
      copyFileSync(path, `${path}.bad`)
    } catch { /* ignore */ }
    return fallback
  }
}

/**
 * 备份一个文件到 `<path>.bak-<stamp>`（存在才备份）。
 * @param {string} path 文件。
 * @param {string} [stamp] 时间戳，默认 ISO 去掉冒号。
 * @returns {string | null} 备份路径。
 */
export function backupFile(path, stamp = new Date().toISOString().replace(/[:.]/g, '-')) {
  if (!existsSync(path)) return null
  const target = `${path}.bak-${stamp}`
  try {
    copyFileSync(path, target)
    return target
  } catch {
    return null
  }
}
