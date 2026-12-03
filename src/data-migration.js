/**
 * 旧数据迁移：把现有 DeepFish 安装里的运行时、模型、提示词和用户数据搬进
 * `<DSH_HOME>/deepfish/`。
 *
 * 原则（任务书 §8.3）：
 *   - 迁移前备份目标位置的同名文件；
 *   - 只复制、不移动、不删除旧数据（迁移失败也不动原文件）；
 *   - 已有更新的目标文件不覆盖；
 *   - 迁移结果写成报告，出问题能对账。
 *
 * 文件去向：
 *   settings.json / api.json            → <DSH_HOME>/deepfish/data/（用 --settings/--api 指过去）
 *   affection.json / memory*.json / tray/ui.json → 运行时根目录（运行时自己写那儿）
 *   bin/ renderer/build/Release/ model/ prompt/ *.txt → 运行时根目录
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** 需要搬进 data/ 的文件（运行时用命令行参数接受路径）。 */
const DATA_FILES = ['settings.json', 'api.json']
/** 需要搬进运行时根目录的文件。 */
const ROOT_FILES = ['affection.json', 'memory.json', 'memory-archive.json', 'errors.log']
/** 需要整体复制的目录（相对运行时根）。 */
const ROOT_DIRS = [
  { from: 'bin', to: 'bin' },
  { from: join('renderer', 'build', 'Release'), to: join('renderer', 'build', 'Release') },
  { from: 'model', to: 'model' },
  { from: 'prompt', to: 'prompt' },
  { from: join('tray'), to: join('tray') },
]
/** 台词/配置类文本文件。 */
const ROOT_TEXT = ['events.txt', 'mutter.txt', 'touch.txt', 'stroke.txt', 'hover.txt', 'dizzy.txt', 'skits.txt', 'alarms.txt', 'welcome.txt']

/**
 * 判断一个目录像不像 DeepFish 安装。
 * @param {string} dir 目录。
 * @returns {{ ok: boolean, has: Record<string, boolean> }} 判定。
 */
export function looksLikeDeepFish(dir) {
  const has = {
    app: existsSync(join(dir, 'bin', 'FishPet.exe')) || existsSync(join(dir, 'bin', 'DeepFish.Runtime.exe')),
    renderer: existsSync(join(dir, 'renderer', 'build', 'Release', 'l2d-render.exe')),
    model: existsSync(join(dir, 'model')),
    prompt: existsSync(join(dir, 'prompt')),
  }
  return { ok: has.app || has.renderer || has.model, has }
}

/**
 * 自动探测旧安装目录。
 * @param {{ pluginRoot: string }} options 参数。
 * @returns {string[]} 候选（按可能性排序）。
 */
export function findLegacyCandidates(options) {
  const home = homedir()
  const names = ['大肥鱼插件', 'DeepFish-desktop-pet-main', 'DeepFish-desktop-pet', 'deepfish', '大肥鱼']
  const roots = [
    home,
    join(home, 'Desktop'),
    join(home, 'Documents'),
    join(home, 'Downloads'),
    resolve(options.pluginRoot, '..'),
    resolve(options.pluginRoot, '..', '..'),
  ]
  const out = []
  for (const root of roots) {
    for (const name of names) {
      const candidate = join(root, name)
      if (existsSync(candidate)) out.push(candidate)
    }
    // 传进来的这一层目录自己也可能就是安装目录
    if (existsSync(root) && looksLikeDeepFish(root).ok) out.push(root)
  }
  return [...new Set(out)].filter((dir) => looksLikeDeepFish(dir).ok)
}

/**
 * 复制一个目录（合并；已存在的文件不覆盖）。
 * @param {string} from 源。
 * @param {string} to 目标。
 * @param {{ overwrite?: boolean }} [options] 选项。
 * @returns {{ copied: number, skipped: number }} 统计。
 */
export function copyTree(from, to, options = {}) {
  const stats = { copied: 0, skipped: 0 }
  if (!existsSync(from)) return stats
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) {
      const inner = copyTree(source, target, options)
      stats.copied += inner.copied
      stats.skipped += inner.skipped
      continue
    }
    if (!entry.isFile()) continue
    if (existsSync(target) && !options.overwrite) {
      stats.skipped += 1
      continue
    }
    try {
      copyFileSync(source, target)
      stats.copied += 1
    } catch {
      stats.skipped += 1
    }
  }
  return stats
}

/**
 * 执行迁移。
 * @param {{
 *   config: any,
 *   dirs: { data: string, deepfish: string, root: string },
 *   pluginRoot: string,
 *   log: any,
 *   dryRun?: boolean,
 * }} options 参数。
 * @returns {Promise<{ migrated: boolean, legacy: string | null, report: any }>} 结果。
 */
export async function migrate(options) {
  const { config, dirs, log } = options
  const dryRun = options.dryRun === true
  const report = {
    at: new Date().toISOString(),
    dryRun,
    legacy: null,
    dataFiles: [],
    rootFiles: [],
    dirs: {},
    skipped: [],
    problems: [],
  }

  if (!dryRun) {
    mkdirSync(dirs.data, { recursive: true })
    mkdirSync(dirs.deepfish, { recursive: true })
  }

  const explicit = config.legacyDir ? resolve(config.legacyDir) : null
  let legacy = explicit
  if (legacy && !existsSync(legacy)) {
    report.problems.push(`配置指定的旧目录不存在：${legacy}`)
    legacy = null
  }
  if (!legacy) {
    const candidates = findLegacyCandidates({ pluginRoot: options.pluginRoot })
      .filter((dir) => resolve(dir) !== resolve(dirs.deepfish))
    legacy = candidates[0] ?? null
    if (candidates.length > 1) log.info('探测到多个候选安装目录，用第一个', candidates)
  }
  if (!legacy) {
    report.skipped.push('没有找到旧的 DeepFish 安装目录')
    log.info('没有旧安装可迁移')
    return { migrated: false, legacy: null, report }
  }
  report.legacy = legacy
  const { has } = looksLikeDeepFish(legacy)
  log.info('开始迁移', legacy, has)

  // 1) 用户数据（settings/api）→ data/
  for (const name of DATA_FILES) {
    const from = join(legacy, name)
    const to = join(dirs.data, name)
    if (!existsSync(from)) continue
    if (existsSync(to)) {
      report.skipped.push(`${name}（目标已存在，不覆盖）`)
      continue
    }
    report.dataFiles.push(name)
    if (!dryRun) {
      try {
        mkdirSync(dirs.data, { recursive: true })
        copyFileSync(from, to)
      } catch (error) {
        report.problems.push(`复制 ${name} 失败：${error.message}`)
      }
    }
  }

  // 2) 运行时根里的数据文件
  for (const name of ROOT_FILES) {
    const from = join(legacy, name)
    const to = join(dirs.deepfish, name)
    if (!existsSync(from)) continue
    if (existsSync(to)) {
      report.skipped.push(`${name}（目标已存在，不覆盖）`)
      continue
    }
    report.rootFiles.push(name)
    if (!dryRun) {
      try {
        mkdirSync(dirs.deepfish, { recursive: true })
        copyFileSync(from, to)
      } catch (error) {
        report.problems.push(`复制 ${name} 失败：${error.message}`)
      }
    }
  }
  for (const name of ROOT_TEXT) {
    const from = join(legacy, name)
    const to = join(dirs.deepfish, name)
    if (!existsSync(from)) continue
    if (existsSync(to)) continue
    report.rootFiles.push(name)
    if (!dryRun) {
      try {
        copyFileSync(from, to)
      } catch (error) {
        report.problems.push(`复制 ${name} 失败：${error.message}`)
      }
    }
  }

  // 3) 运行时本体：只在目标缺的时候才搬，避免把用户升级过的二进制覆盖回去
  for (const mapping of ROOT_DIRS) {
    const from = join(legacy, mapping.from)
    if (!existsSync(from)) continue
    const to = join(dirs.deepfish, mapping.to)
    if (existsSync(to) && hasFiles(to)) {
      report.skipped.push(`${mapping.to}/（目标已存在）`)
      continue
    }
    if (!dryRun) {
      const stats = copyTree(from, to)
      report.dirs[mapping.to] = stats
    } else {
      report.dirs[mapping.to] = { copied: countFiles(from), skipped: 0 }
    }
  }

  // 4) 报告
  if (!dryRun) {
    try {
      writeFileSync(join(dirs.data, 'migration-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
    } catch (error) {
      report.problems.push(`写迁移报告失败：${error.message}`)
    }
  }
  const migrated = report.dataFiles.length + report.rootFiles.length + Object.keys(report.dirs).length > 0
  log.info('迁移结束', { migrated, data: report.dataFiles.length, files: report.rootFiles.length, dirs: Object.keys(report.dirs).length })
  return { migrated, legacy, report }
}

/**
 * 目录里有没有文件（递归）。
 * @param {string} dir 目录。
 * @returns {boolean} 有没有。
 */
export function hasFiles(dir) {
  return countFiles(dir) > 0
}

/**
 * 数目录里的文件数。
 * @param {string} dir 目录。
 * @returns {number} 个数。
 */
export function countFiles(dir) {
  let count = 0
  if (!existsSync(dir)) return 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(join(dir, entry.name))
    else if (entry.isFile()) count += 1
  }
  return count
}

/**
 * 目录大小（字节，便于诊断）。
 * @param {string} dir 目录。
 * @returns {number} 字节数。
 */
export function dirSize(dir) {
  let total = 0
  if (!existsSync(dir)) return 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) total += dirSize(full)
    else if (entry.isFile()) {
      try {
        total += statSync(full).size
      } catch { /* ignore */ }
    }
  }
  return total
}
