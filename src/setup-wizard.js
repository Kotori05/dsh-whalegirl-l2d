/** DeepFish 的显示环境检查与 Electron 设置向导。 */
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { DEFAULTS } from '../config.js'
import { readJsonSafe, writeJsonAtomic } from './atomic.js'
import { ensureElectron, installedRuntimeDir } from './electron-provisioner.js'
import { directories, pluginPaths } from './paths.js'

export const LINKS = Object.freeze({
  model: 'https://www.bilibili.com/video/BV1KmxY66EZ3/',
})

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

export function hasMochiRuntime(pluginRoot = pluginPaths.root) {
  try {
    return statSync(join(pluginRoot, 'ui', 'mochi-runtime.js'), { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

async function checkElectron(deps) {
  const config = { ...DEFAULTS, ...deps.config }
  const result = await ensureElectron({
    config,
    dirs: deps.dirs,
    pluginRoot: deps.pluginRoot ?? pluginPaths.root,
    log: deps.log ?? silentLog,
    env: deps.env,
    downloadEnabled: false,
  })
  return result.ok
    ? { id: 'electron', status: 'ok', detail: `已找到 Electron（${result.dir}）` }
    : { id: 'electron', status: 'missing', detail: `没有可用的 Electron（${installedRuntimeDir(deps.dirs.electron, config.electronVersion)}）` }
}

function skipFile(deps) {
  return join(deps.dirs.data, 'setup-skips.json')
}

function loadSkips(deps) {
  const value = readJsonSafe(skipFile(deps), [])
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

function skipElectron(deps) {
  const list = new Set(loadSkips(deps))
  list.add('electron')
  try {
    mkdirSync(deps.dirs.data, { recursive: true })
    writeJsonAtomic(skipFile(deps), [...list])
    return true
  } catch {
    return false
  }
}

/** 仅在配置要求使用独立窗口时，缺少 Electron 才影响就绪状态。 */
export async function inspectSetup(deps) {
  const electronWanted = deps.config?.displayMode === 'electron'
  const skipped = loadSkips(deps).filter((id) => id === 'electron')
  const step = { ...await checkElectron(deps), optional: !electronWanted }
  const missing = step.status !== 'ok' && !skipped.includes(step.id)
  const nextMissing = missing && electronWanted ? step.id : null
  return {
    steps: [step],
    runtimeAvailable: hasMochiRuntime(deps.pluginRoot),
    ready: nextMissing === null,
    nextMissing,
    skipped,
    electronWanted,
    optionalMissing: missing && !electronWanted ? [step.id] : [],
  }
}

export function describeMissing(report) {
  if (report.nextMissing === 'electron') {
    return { missing: ['Electron 运行时'], text: '独立窗口需要 Electron。运行 node src/setup-wizard.js 可下载安装。' }
  }
  return { missing: [], text: '浏览器显示已可用。' }
}

function printReport(report, io = { say: (line) => console.log(line) }) {
  const [step] = report.steps
  io.say('DeepFish 显示环境检查')
  io.say(report.runtimeAvailable ? 'Mochi2D 渲染组件已就绪。' : '安装包缺少 Mochi2D 渲染组件，将使用内置矢量角色。')
  io.say(step.detail)
  if (step.status !== 'ok' && report.skipped.includes(step.id)) io.say('已跳过 Electron 设置。')
  if (step.status !== 'ok') io.say(describeMissing(report).text)
}

export async function runWizard({ deps, io, autoYes = false, provisionElectron = ensureElectron }) {
  const done = []
  const skipped = []
  let report = await inspectSetup(deps)
  const needsSetup = () => report.steps[0].status !== 'ok' && !report.skipped.includes('electron')
  while (deps.config?.displayMode !== 'browser' && needsSetup()) {
    const [step] = report.steps
    io.say(step.detail)
    const answer = autoYes
      ? 'b'
      : (await io.ask('[b] 下载 Electron   [回车] 重新检查   [s] 跳过   [q] 退出 > ')).trim().toLowerCase()
    if (answer === 'q') return { done, skipped, quit: true }
    if (answer === 's') {
      if (skipElectron(deps)) {
        skipped.push('electron')
        report = await inspectSetup(deps)
      } else {
        io.say('无法保存跳过记录。')
      }
      break
    }
    if (answer === 'b') {
      const result = await provisionElectron({
        config: { ...DEFAULTS, ...deps.config, autoInstallElectron: true },
        dirs: deps.dirs,
        pluginRoot: deps.pluginRoot ?? pluginPaths.root,
        log: deps.log ?? silentLog,
        env: deps.env,
        onProgress: ({ detail }) => { if (detail) io.say(detail) },
      })
      if (!result.ok) {
        io.say(result.reason ?? 'Electron 下载失败。')
        if (autoYes) return { done, skipped, quit: false, failed: true }
        continue
      }
    }
    report = await inspectSetup(deps)
    if (report.steps[0].status === 'ok') done.push('electron')
    else if (autoYes) return { done, skipped, quit: false, failed: true }
  }
  printReport(report, io)
  return { done, skipped, quit: false }
}

/** CLI：--check 输出报告，--json 输出 JSON，--yes 自动准备独立窗口。 */
export async function main() {
  const config = {
    ...DEFAULTS,
    electronVersion: process.env.DEEPFISH_ELECTRON_VERSION || DEFAULTS.electronVersion,
  }
  const deps = { config, dirs: directories(), pluginRoot: pluginPaths.root }
  if (process.argv.includes('--check') || process.argv.includes('--json')) {
    const report = await inspectSetup(deps)
    if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
    else printReport(report)
    return report.ready ? 0 : 15
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const result = await runWizard({
      deps,
      io: {
        ask: (question) => new Promise((resolve) => rl.question(question, resolve)),
        say: (line) => console.log(line),
      },
      autoYes: process.argv.includes('--yes'),
    })
    return result.failed ? 15 : 0
  } finally {
    rl.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    console.error('设置向导出错：', error?.message ?? error)
    process.exitCode = 1
  })
}
