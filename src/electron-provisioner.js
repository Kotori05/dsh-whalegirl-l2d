/**
 * Electron 运行时解析与供给（Provisioner）。
 *
 * 解析优先级（任务书 §3.1）：
 *   1. 明确的 DSH Electron 路径（DSH_DESKTOP_NODE_EXECUTABLE / DSH_NODE_EXECUTABLE）
 *      —— **必须验证它真是 Electron**，不能把普通 node.exe 当 Electron。
 *   2. 插件安装树里可解析的 `electron` 模块。
 *   3. <DSH_HOME>/deepfish/runtime/electron/<精确版本>/ —— 由本插件下载安装。
 *   4. 绝不把 process.execPath 直接当 Electron。
 *
 * 两种 Electron 形态：
 *   - `vanilla`：原生 electron.exe（npm electron 包的 dist/、或我们下载的发行包）。
 *     启动方式 `electron.exe <appDir>`。
 *   - `packaged`：装了别的应用的 Electron（例如 DSH Desktop 的 DSH.exe，
 *     旁边有 resources/app.asar）。它只认自己的 resources/app，所以要先供给一个
 *     「启动器目录」：硬链接（失败则复制）运行时文件，再把自己的 resources/app
 *     写进去。这是 dsh-island 的做法，这里按同样的思路实现。
 *
 * 下载：GitHub Releases 优先，失败换 npmmirror 镜像；SHA-256 校验；解压到临时
 * 目录，验证通过后原子改名切换；保留上一份可用运行时用于回滚；绝不重复下载。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const require = createRequire(import.meta.url)

/** 内置的已知版本 SHA-256（win32-x64）。其它版本靠 SHASUMS256.txt 校验。 */
const KNOWN_SHA256 = Object.freeze({
  '39.8.10': '4478410a35a8399b7745085096695a37877f176755182a71e27eddc245cd98d5',
})

/** 下载源模板；`{version}` 与 `{file}` 会被替换。
 *  国内直连 GitHub 的发行包经常卡住，所以默认先用 npmmirror 镜像，
 *  失败再回落到 GitHub 官方（可用 electronMirror 配置覆盖顺序）。 */
const SOURCES = Object.freeze([
  'https://npmmirror.com/mirrors/electron/{version}/{file}',
  'https://github.com/electron/electron/releases/download/v{version}/{file}',
])

/** 判定一份 Electron 运行时是否完整所需的文件（Windows 布局）。 */
const REQUIRED_FILES = Object.freeze(['resources.pak', 'icudtl.dat'])

/**
 * 平台对应的发行包文件名。
 * @param {string} version 版本。
 * @returns {string} 文件名。
 */
export function assetName(version) {
  return `electron-v${version}-win32-x64.zip`
}

/**
 * 检查一个目录是不是可启动的 Electron 运行时。
 * @param {string} dir 运行时目录。
 * @param {{ exeName?: string }} [options] 选项。
 * @returns {{ ok: boolean, exe: string | null, kind: 'vanilla' | 'packaged' | null, version: string | null, problems: string[] }} 结果。
 */
export function inspectRuntime(dir, options = {}) {
  const problems = []
  if (!dir || !existsSync(dir)) {
    return { ok: false, exe: null, kind: null, version: null, problems: ['目录不存在'] }
  }
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return { ok: false, exe: null, kind: null, version: null, problems: [`读不了目录：${error.message}`] }
  }
  const exes = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.exe'))
    .map((entry) => entry.name)
    .filter((name) => !/^unins/i.test(name))
  const preferred = options.exeName
    ? exes.find((name) => name.toLowerCase() === options.exeName.toLowerCase())
    : undefined
  const exeName = preferred ?? exes[0]
  if (!exeName) problems.push('目录里没有 .exe')
  for (const required of REQUIRED_FILES) {
    if (!existsSync(join(dir, required))) problems.push(`缺少 ${required}`)
  }
  let kind = null
  if (existsSync(join(dir, 'resources', 'app.asar')) || existsSync(join(dir, 'resources', 'app'))) {
    kind = 'packaged'
  } else if (existsSync(join(dir, 'resources', 'default_app.asar'))) {
    kind = 'vanilla'
  } else if (existsSync(join(dir, 'resources'))) {
    // 没有 default_app.asar 也没有自己的 app：仍按 vanilla 处理（老版本布局）。
    kind = 'vanilla'
  } else {
    problems.push('缺少 resources/')
  }
  let version = null
  try {
    const raw = readFileSync(join(dir, 'version'), 'utf8').trim()
    const parsed = raw ? JSON.parse(raw) : null
    if (typeof parsed === 'string') version = parsed
    else if (parsed && typeof parsed === 'object' && typeof parsed.version === 'string') version = parsed.version
  } catch { /* 没有 version 文件不算错 */ }
  return {
    ok: problems.length === 0,
    exe: exeName ? join(dir, exeName) : null,
    kind,
    version,
    problems,
  }
}

/**
 * 找一个「明确给出的」Electron 路径候选。
 * @param {Record<string, string | undefined>} env 环境变量。
 * @returns {{ dir: string, source: string, exeName?: string }[]} 候选。
 */
export function explicitCandidates(env = process.env) {
  const out = []
  const desktop = env.DSH_DESKTOP_NODE_EXECUTABLE
  if (desktop && existsSync(desktop)) {
    out.push({ dir: dirname(desktop), source: 'DSH_DESKTOP_NODE_EXECUTABLE', exeName: basename(desktop) })
  }
  const nodeExe = env.DSH_NODE_EXECUTABLE
  if (nodeExe && existsSync(nodeExe)) {
    out.push({ dir: dirname(nodeExe), source: 'DSH_NODE_EXECUTABLE', exeName: basename(nodeExe) })
  }
  const install = env.DSH_INSTALL_DIR
  if (install && existsSync(install)) {
    // DSH_INSTALL_DIR 可能是 app.asar 文件，也可能是安装目录
    const dir = statSync(install).isDirectory() ? install : dirname(dirname(install))
    if (existsSync(dir)) out.push({ dir, source: 'DSH_INSTALL_DIR' })
  }
  return out
}

/**
 * 通过 `electron` 模块拿到原生运行时目录。
 * @param {string} base 解析根。
 * @returns {string | null} dist 目录。
 */
export function moduleRuntime(base) {
  try {
    const requireFrom = createRequire(join(base, 'package.json'))
    const electronEntry = requireFrom.resolve('electron')
    // electron/index.js 导出的就是可执行文件路径
    const mod = requireFrom('electron')
    if (typeof mod === 'string' && existsSync(mod)) return dirname(mod)
    // 退一步：从包目录推 dist/
    const pkgDir = dirname(electronEntry)
    const dist = join(pkgDir, 'dist')
    if (existsSync(dist)) return dist
  } catch { /* 没装就算 */ }
  return null
}

/**
 * 已安装到 DSH_HOME 的插件专属运行时。
 * @param {string} electronRoot <DSH_HOME>/.../electron
 * @param {string} version 版本。
 * @returns {string} 目录。
 */
export function installedRuntimeDir(electronRoot, version) {
  return join(electronRoot, version)
}

/**
 * 解析可用 Electron，必要时安装。
 * @param {{
 *   config: { electronVersion: string, electronMirror?: string, autoInstallElectron?: boolean },
 *   dirs: { electron: string },
 *   pluginRoot: string,
 *   log: any,
 *   env?: Record<string, string | undefined>,
 *   onProgress?: (progress: { phase: string, percent?: number, detail?: string }) => void,
 *   downloadEnabled?: boolean,
 * }} options 参数。
 * @returns {Promise<{ ok: boolean, exe?: string, dir?: string, kind?: string, source?: string, version?: string, reason?: string, problems?: string[] }>} 结果。
 */
export async function ensureElectron(options) {
  const { config, dirs, log } = options
  const env = options.env ?? process.env
  const progress = options.onProgress ?? (() => {})
  const version = config.electronVersion

  // 1) 明确给出的桌面 Electron
  for (const candidate of explicitCandidates(env)) {
    const info = inspectRuntime(candidate.dir, { exeName: candidate.exeName })
    if (info.ok) {
      log.info('复用 DSH Electron 运行时', candidate.source, info.kind, info.version)
      return { ok: true, exe: info.exe, dir: candidate.dir, kind: info.kind, source: candidate.source, version: info.version }
    }
    log.debug('候选 Electron 不可用', candidate.source, info.problems)
  }

  // 2) 插件安装树里的 electron 模块
  const moduleDir = moduleRuntime(options.pluginRoot)
  if (moduleDir) {
    const info = inspectRuntime(moduleDir)
    if (info.ok) {
      log.info('使用插件本地 electron 模块', moduleDir)
      return { ok: true, exe: info.exe, dir: moduleDir, kind: info.kind, source: 'module', version: info.version }
    }
    log.debug('本地 electron 模块不可用', info.problems)
  }

  // 3) 已安装的插件专属运行时
  const target = installedRuntimeDir(dirs.electron, version)
  const cached = inspectRuntime(target)
  if (cached.ok) {
    log.info('使用已安装的 Electron 运行时', target)
    return { ok: true, exe: cached.exe, dir: target, kind: cached.kind, source: 'installed', version }
  }

  // 4) 安装
  if (config.autoInstallElectron === false || options.downloadEnabled === false) {
    return { ok: false, reason: '没有可用的 Electron 运行时，且自动安装被关闭', problems: cached.problems }
  }
  try {
    const installed = await installElectron({ ...options, version, target, onProgress: progress })
    return installed
  } catch (error) {
    log.error('安装 Electron 失败', error?.message ?? error)
    return { ok: false, reason: `安装 Electron 失败：${error?.message ?? error}` }
  }
}

/**
 * 下载并安装一份固定版本的 Electron。
 * @param {{
 *   version: string,
 *   target: string,
 *   dirs: { electron: string },
 *   config: { electronMirror?: string },
 *   log: any,
 *   onProgress?: Function,
 *   fetchImpl?: typeof fetch,
 * }} options 参数。
 * @returns {Promise<{ ok: boolean, exe?: string, dir?: string, kind?: string, source?: string, version?: string, reason?: string }>} 结果。
 */
export async function installElectron(options) {
  const { version, target, log } = options
  const progress = options.onProgress ?? (() => {})
  const fetchImpl = options.fetchImpl ?? fetch
  const file = assetName(version)
  const downloads = join(options.dirs.electron, 'downloads')
  mkdirSync(downloads, { recursive: true })
  mkdirSync(options.dirs.electron, { recursive: true })
  const zipPath = join(downloads, file)

  progress({ phase: 'resolve', detail: `准备安装 Electron ${version}` })
  const expected = await expectedChecksum({ version, file, config: options.config, log, fetchImpl })

  let reused = false
  if (existsSync(zipPath) && expected) {
    const actual = await sha256File(zipPath)
    if (actual === expected) {
      reused = true
      log.info('复用已下载的 Electron 压缩包', zipPath)
    } else {
      log.warn('已下载的压缩包校验不符，重新下载')
      rmSync(zipPath, { force: true })
    }
  }

  if (!reused) {
    const urls = buildUrls({ version, file, mirror: options.config?.electronMirror })
    let lastError = null
    for (const url of urls) {
      try {
        progress({ phase: 'download', percent: 0, detail: url })
        await downloadTo({ url, file: zipPath, expected, fetchImpl, log, onProgress: progress })
        lastError = null
        break
      } catch (error) {
        lastError = error
        log.warn('下载源失败', url, error?.message ?? error)
        rmSync(zipPath, { force: true })
      }
    }
    if (lastError) throw new Error(`所有下载源都失败：${lastError.message}`)
  }

  progress({ phase: 'extract', detail: '解压 Electron' })
  const staging = `${target}.tmp-${process.pid}-${Date.now()}`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  try {
    extractZip(zipPath, staging, log)
    // 有些包会多套一层目录
    const actualRoot = flattenSingleDir(staging, log)
    const info = inspectRuntime(actualRoot)
    if (!info.ok) throw new Error(`解压出来的运行时不可用：${info.problems.join('；')}`)
    if (existsSync(target)) {
      const backup = `${target}.old-${Date.now()}`
      renameSync(target, backup)
      log.info('旧 Electron 运行时已备份', backup)
      pruneOld(options.dirs.electron, 2, log)
    }
    renameSync(actualRoot, target)
    if (actualRoot !== staging) rmSync(staging, { recursive: true, force: true })
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }

  const final = inspectRuntime(target)
  if (!final.ok) return { ok: false, reason: `安装后校验失败：${final.problems.join('；')}` }
  writeFileSync(join(target, '.deepfish-installed.json'), JSON.stringify({
    version, file, at: new Date().toISOString(), checksum: expected ?? null,
  }, null, 2))
  progress({ phase: 'done', percent: 100, detail: target })
  log.info('Electron 运行时安装完成', target)
  return { ok: true, exe: final.exe, dir: target, kind: final.kind, source: 'downloaded', version }
}

/**
 * 拼下载地址（配置的镜像优先）。
 * @param {{ version: string, file: string, mirror?: string }} options 参数。
 * @returns {string[]} 地址列表。
 */
export function buildUrls(options) {
  const urls = []
  if (options.mirror) {
    const prefix = options.mirror.endsWith('/') ? options.mirror : options.mirror + '/'
    if (prefix.includes('{file}')) {
      urls.push(prefix.replaceAll('{version}', options.version).replaceAll('{file}', options.file))
    } else if (prefix.includes('{version}')) {
      urls.push(`${prefix.replaceAll('{version}', options.version)}${options.file}`)
    } else {
      urls.push(`${prefix}${options.version}/${options.file}`)
    }
  }
  for (const template of SOURCES) {
    urls.push(template.replaceAll('{version}', options.version).replaceAll('{file}', options.file))
  }
  return [...new Set(urls)]
}

/**
 * 拿期望的 SHA-256：内置表 → SHASUMS256.txt。
 * @param {{ version: string, file: string, config: any, log: any, fetchImpl: typeof fetch }} options 参数。
 * @returns {Promise<string | null>} 校验和。
 */
export async function expectedChecksum(options) {
  if (KNOWN_SHA256[options.version]) return KNOWN_SHA256[options.version]
  const urls = buildUrls({ version: options.version, file: 'SHASUMS256.txt', mirror: options.config?.electronMirror })
  for (const url of urls) {
    try {
      const response = await options.fetchImpl(url, { redirect: 'follow' })
      if (!response.ok) continue
      const text = await response.text()
      for (const line of text.split(/\r?\n/)) {
        const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim())
        if (match && match[2] === options.file) return match[1].toLowerCase()
      }
    } catch (error) {
      options.log?.debug('取 SHASUMS256 失败', url, error?.message)
    }
  }
  options.log?.warn('拿不到校验和，本次下载无法做 SHA-256 校验')
  return null
}

/**
 * 下载文件并校验。
 * @param {{ url: string, file: string, expected: string | null, fetchImpl: typeof fetch, log: any, onProgress: Function }} options 参数。
 */
async function downloadTo(options) {
  // 卡住检测：30 秒没有新数据就放弃这个源，换下一个（国内访问 GitHub 经常会这样）。
  const controller = new AbortController()
  let lastDataAt = Date.now()
  const watchdog = setInterval(() => {
    if (Date.now() - lastDataAt > 30000) controller.abort(new Error('下载停滞 30 秒'))
  }, 5000)
  watchdog.unref?.()
  const response = await options.fetchImpl(options.url, { redirect: 'follow', signal: controller.signal })
  if (!response.ok || !response.body) {
    clearInterval(watchdog)
    throw new Error(`HTTP ${response.status}`)
  }
  const total = Number(response.headers.get('content-length') ?? 0)
  const hash = createHash('sha256')
  let received = 0
  let lastReport = 0
  const source = Readable.fromWeb(response.body)
  const sink = createWriteStream(options.file)
  source.on('data', (chunk) => {
    lastDataAt = Date.now()
    hash.update(chunk)
    received += chunk.length
    const now = Date.now()
    if (now - lastReport > 1000) {
      lastReport = now
      options.onProgress({
        phase: 'download',
        percent: total ? Math.round((received / total) * 100) : undefined,
        detail: `${Math.round(received / 1048576)} MB${total ? ` / ${Math.round(total / 1048576)} MB` : ''}`,
      })
    }
  })
  try {
    await pipeline(source, sink)
  } catch (error) {
    clearInterval(watchdog)
    throw new Error(`下载中断（${Math.round(received / 1048576)} MB）：${error?.message ?? error}`)
  } finally {
    clearInterval(watchdog)
  }
  const actual = hash.digest('hex')
  if (options.expected && actual !== options.expected) {
    throw new Error(`SHA-256 不符：期望 ${options.expected}，实际 ${actual}`)
  }
  options.log.info('下载完成', options.file, `${Math.round(received / 1048576)} MB`, options.expected ? '校验通过' : '未校验')
}

/**
 * 算文件 SHA-256。
 * @param {string} path 文件。
 * @returns {Promise<string>} 十六进制摘要。
 */
export async function sha256File(path) {
  const { createReadStream } = await import('node:fs')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/**
 * 解压 zip：优先用系统 tar（Win10 1803+ 自带，速度快），退回 PowerShell。
 * @param {string} zip zip 文件。
 * @param {string} dir 目标目录。
 * @param {any} log 日志。
 */
export function extractZip(zip, dir, log) {
  // 先用带输出的方式跑，能拿到错误信息；受限环境里抓管道会被拒（EPERM），
  // 这种情况下退回 stdio:'ignore'，只看退出码。
  const run = (command, args) => {
    const piped = spawnSync(command, args, { windowsHide: true, encoding: 'utf8' })
    if (!piped.error) return piped
    return spawnSync(command, args, { windowsHide: true, stdio: 'ignore' })
  }
  const tar = run('tar.exe', ['-xf', zip, '-C', dir])
  if (tar.status === 0) return
  log?.debug('tar 解压失败，改用 PowerShell', (tar.stderr || '').slice(0, 200))
  const script = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zip.replace(/'/g, "''")}','${dir.replace(/'/g, "''")}')`
  const ps = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
  if (ps.status !== 0) throw new Error(`解压失败（码 ${ps.status}）：${((ps.stderr || tar.stderr || '') + '').slice(0, 400)}`)
}

/**
 * 如果解压结果只有一层目录，就下沉一层。
 * @param {string} dir 解压目录。
 * @param {any} log 日志。
 * @returns {string} 真正的运行时根。
 */
export function flattenSingleDir(dir, log) {
  const entries = readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.'))
  const dirs = entries.filter((entry) => entry.isDirectory())
  const files = entries.filter((entry) => entry.isFile())
  if (dirs.length === 1 && files.length === 0) {
    log?.debug?.('解压结果多了一层目录，下沉', dirs[0].name)
    return join(dir, dirs[0].name)
  }
  return dir
}

/**
 * 比较两个 `1.2.3` 版本号。
 * @param {string} a 版本。
 * @param {string} b 版本。
 * @returns {number} 负数表示 a 更小。
 */
export function compareVersions(a, b) {
  const left = String(a).split('.').map(Number)
  const right = String(b).split('.').map(Number)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * 只保留最近 n 个版本目录 + 清理过期临时目录。
 * @param {string} electronRoot 运行时根。
 * @param {number} keep 保留个数。
 * @param {any} log 日志。
 */
export function pruneOld(electronRoot, keep, log) {
  let entries
  try {
    entries = readdirSync(electronRoot, { withFileTypes: true })
  } catch {
    return
  }
  const versions = entries
    .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
    .map((entry) => ({ name: entry.name, at: statSync(join(electronRoot, entry.name)).mtimeMs }))
    // 先按修改时间，再按版本号（同一毫秒建出来的目录也能稳定排序）
    .sort((a, b) => b.at - a.at || compareVersions(b.name, a.name))
  for (const stale of versions.slice(keep)) {
    try {
      rmSync(join(electronRoot, stale.name), { recursive: true, force: true })
      log?.info?.('清理旧 Electron 运行时', stale.name)
    } catch { /* ignore */ }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!/\.(tmp|old)-/.test(entry.name)) continue
    try {
      rmSync(join(electronRoot, entry.name), { recursive: true, force: true })
    } catch { /* ignore */ }
  }
}

/**
 * 为 packaged Electron 供给启动器目录：
 *   <electron>/launcher-<fingerprint>/
 *     <原运行时里的文件>            （硬链接，失败退回复制）
 *     resources/app/package.json   （指向插件的 desktop/main.js）
 *     resources/app/bootstrap.cjs
 * @param {{
 *   runtimeDir: string,
 *   electronRoot: string,
 *   pluginDesktopDir: string,
 *   log: any,
 * }} options 参数。
 * @returns {{ ok: boolean, exe?: string, dir?: string, reason?: string }} 结果。
 */
export function prepareLauncher(options) {
  const { runtimeDir, electronRoot, pluginDesktopDir, log } = options
  const info = inspectRuntime(runtimeDir)
  if (!info.ok) return { ok: false, reason: `运行时不可用：${info.problems.join('；')}` }
  if (info.kind === 'vanilla') {
    return { ok: true, exe: info.exe, dir: runtimeDir }
  }
  const fingerprint = createHash('sha1')
    .update(`${runtimeDir}|${statSync(runtimeDir).mtimeMs}|${basename(info.exe ?? '')}`)
    .digest('hex')
    .slice(0, 12)
  const launcher = join(electronRoot, `launcher-${fingerprint}`)
  const appDir = join(launcher, 'resources', 'app')
  const exeName = basename(info.exe)

  const ready = existsSync(join(launcher, exeName)) && existsSync(join(appDir, 'package.json'))
  if (!ready) {
    rmSync(launcher, { recursive: true, force: true })
    mkdirSync(launcher, { recursive: true })
    let linked = 0
    let copied = 0
    for (const entry of readdirSync(runtimeDir, { withFileTypes: true })) {
      if (entry.name === 'resources') continue
      const from = join(runtimeDir, entry.name)
      const to = join(launcher, entry.name)
      if (entry.isDirectory()) {
        copyTree(from, to)
        copied += 1
        continue
      }
      try {
        linkOrCopy(from, to)
        linked += 1
      } catch (error) {
        log?.warn?.('链接运行时文件失败', entry.name, error?.message)
      }
    }
    // resources：除了 app / app.asar 之外的都拿过来
    const resourcesFrom = join(runtimeDir, 'resources')
    if (existsSync(resourcesFrom)) {
      mkdirSync(join(launcher, 'resources'), { recursive: true })
      for (const entry of readdirSync(resourcesFrom, { withFileTypes: true })) {
        if (entry.name === 'app.asar' || entry.name === 'app') continue
        const from = join(resourcesFrom, entry.name)
        const to = join(launcher, 'resources', entry.name)
        if (entry.isDirectory()) copyTree(from, to)
        else linkOrCopy(from, to)
      }
    }
    mkdirSync(appDir, { recursive: true })
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({
      name: 'deepfish-launcher',
      version: '1.0.0',
      private: true,
      main: 'bootstrap.cjs',
    }, null, 2))
    writeFileSync(join(appDir, 'bootstrap.cjs'), [
      "'use strict'",
      '// DeepFish 启动器：把真正的 Electron 主进程代码从插件目录加载进来。',
      '// 插件目录通过环境变量传入，所以插件升级后这里不用改。',
      "const path = require('node:path')",
      "const { pathToFileURL } = require('node:url')",
      'const entry = process.env.DEEP_PET_MAIN',
      "if (!entry) { console.error('DEEP_PET_MAIN 没设置'); process.exit(2) }",
      'require(entry)',
      '',
    ].join('\n'))
    log?.info?.('Electron 启动器已供给', launcher, { linked, copied })
  }
  const launcherExe = join(launcher, exeName)
  if (!existsSync(launcherExe)) return { ok: false, reason: '启动器里没有可执行文件' }
  return { ok: true, exe: launcherExe, dir: launcher }
}

/** 递归复制目录。 */
function copyTree(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) copyTree(source, target)
    else if (entry.isFile()) copyFileSync(source, target)
  }
}

/** 硬链接优先，失败退回复制。 */
function linkOrCopy(from, to) {
  try {
    const { linkSync } = require('node:fs')
    linkSync(from, to)
    return 'link'
  } catch {
    copyFileSync(from, to)
    return 'copy'
  }
}
