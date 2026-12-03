/**
 * DeepFish 首次设置向导 —— 把「外部依赖」一件件讲清楚、检查、装好。
 *
 * 为什么要它：单插件能管住自己的代码，但有三样东西**没法也不该打包**——
 *   ① Live2D Cubism SDK for Native（要用户本人同意许可）
 *   ② Live2D 模型（B 站 UP 主分享，遵守作者规则）
 *   ③ .NET 10 SDK / C++ 生成工具（编译运行时和渲染器需要）
 * 任务书 §8.1 / §8.2 要求「未准备 → 首次设置向导引导选择/编译」，这就是那个向导。
 *
 * 设计三条原则：
 *   · **一次只讲一件事**，用户做完按回车重新检查，不一次丢一堆链接；
 *   · **能自动的就自动**（Electron 下载、打补丁、编译、自检），做不了的给「打开
 *     下载页 / 打开目标文件夹」，并说清楚放哪儿；
 *   · **可中断可续**：跳过的步骤记在 `data/setup-skips.json`，下次不再啰嗦。
 *
 * 用法（在插件目录里）：
 *   node src/setup-wizard.js            交互式，一步一步来
 *   node src/setup-wizard.js --check    只体检，打印表格（退出码 0=就绪 / 15=缺东西）
 *   node src/setup-wizard.js --json     机器可读
 *   node src/setup-wizard.js --yes      自动跑所有「能自动」的步骤，遇到要人做的停下
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { capture, runInherit } from './exec.js'
import { directories, pluginPaths, runtimeLayout } from './paths.js'
import { inspectRuntime, installedRuntimeDir } from './electron-provisioner.js'
import { readJsonSafe, writeJsonAtomic } from './atomic.js'
import { findSdk } from './sdk-probe.js'

/** 步骤顺序 = 真实依赖顺序：能跑起来 → 能编译 → 有素材 → 打完补丁 → 编译 → 自检。 */
export const STEP_ORDER = ['electron', 'sources', 'dotnet', 'msvc', 'sdk', 'model', 'patch', 'build', 'verify']

/**
 * 除了 Electron，其余步骤**只有走原生模式才需要**。
 * 插件内置了纯 JS 运行时（`runtimeMode: 'auto'` 会在没有 exe 时自动使用），
 * 所以「零 exe」路径下这些都算可选。
 */
export const NATIVE_ONLY_STEPS = Object.freeze(['sources', 'dotnet', 'msvc', 'sdk', 'model', 'patch', 'build', 'verify'])

/** 每一步的标题与「为什么需要」。 */
export const STEP_META = Object.freeze({
  electron: {
    title: 'Electron 运行时',
    why: '桌面窗口本身由 Electron 渲染；插件会自动供给固定版本，不用你装。',
    weight: '约 130 MB 下载，只需一次',
  },
  sources: {
    title: 'DeepFish 运行时源码',
    why: '要编译运行时和 Live2D 渲染器，得先有源码树（含 setup.ps1 和 src/）。',
    weight: '首次 clone 约 12 MB',
  },
  dotnet: {
    title: '.NET 10 SDK',
    why: '编译 DeepFish 的 .NET 运行时（FishPet）要用它。',
    weight: '约 300 MB 安装包',
  },
  msvc: {
    title: 'MSVC C++ 生成工具',
    why: '编译 Live2D 原生渲染器（l2d-render.exe，C++/D3D11）要用它。',
    weight: '约 2 GB（Visual Studio 生成工具）',
  },
  sdk: {
    title: 'Live2D Cubism SDK for Native',
    why: '编译 l2d-render.exe 要用官方 SDK。许可要你本人看过并同意，插件不能代同意、也不能打包。',
    weight: '约 27 MB 压缩包，解压到运行时根目录的 sdk/（zip 直接丢进去也行）',
  },
  model: {
    title: 'Live2D 模型文件',
    why: '角色模型由 B 站 UP 主分享，按 TA 的说明获取；插件不打包、也不替你同意使用规则。',
    weight: '几十 MB，解压到运行时根目录的 model/',
  },
  patch: {
    title: '运行时 headless 补丁',
    why: '让运行时不再自己开 WPF 窗口，改为把帧和台词交给 Electron。',
    weight: '6 处小改动，可一键还原',
  },
  build: {
    title: '编译运行时与渲染器',
    why: '生成 bin/FishPet.exe 和 renderer/build/Release/l2d-render.exe。',
    weight: '首次几分钟',
  },
  verify: {
    title: '自检',
    why: '确认 headless 运行时能连上通道、能自己退场，不留孤儿进程。',
    weight: '约 10 秒',
  },
})

/** 外部地址（都要用户本人看过许可）。 */
const LINKS = Object.freeze({
  cubismSdk: 'https://www.live2d.com/sdk/download/native/',
  model: 'https://www.bilibili.com/video/BV1KmxY66EZ3/',
  dotnet: 'https://dotnet.microsoft.com/download/dotnet/10.0',
  msvc: 'https://visualstudio.microsoft.com/visual-cpp-build-tools/',
  repo: 'https://github.com/Rockau/DeepFish-desktop-pet',
})

/** 头部字符串，用来认「这个 exe 是不是打过补丁的运行时」。 */
const PATCH_MARKER = 'deepfish-headless-patch'

/**
 * 在目录里递归找一个文件名。
 * @param {string} dir 起始目录。
 * @param {string} name 文件名。
 * @param {number} [depth] 最大深度。
 * @returns {string | null} 找到的路径。
 */
export function findFile(dir, name, depth = 6) {
  if (!existsSync(dir) || depth < 0) return null
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name === name) return join(dir, entry.name)
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'bin' || entry.name === 'obj') continue
    const found = findFile(join(dir, entry.name), name, depth - 1)
    if (found) return found
  }
  return null
}

/**
 * 找子目录的最近一层（比如 sdk/ 里解压出来会多套一层）。
 * @param {string} dir 目录。
 * @returns {string[]} 直接子目录。
 */
function subdirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name))
  } catch {
    return []
  }
}

/**
 * 检查一个步骤。
 * @param {string} id 步骤 id。
 * @param {any} deps 依赖（config/dirs/pluginRoot/env/log）。
 * @returns {Promise<{ id: string, status: 'ok' | 'missing' | 'unknown', detail: string, fix?: any }>} 结果。
 */
export async function checkStep(id, deps) {
  const { config, dirs } = deps
  const env = deps.env ?? process.env
  const root = dirs.deepfish
  switch (id) {
    case 'electron': {
      const target = installedRuntimeDir(dirs.electron, config.electronVersion)
      const installed = inspectRuntime(target)
      if (installed.ok) return { id, status: 'ok', detail: `已安装 ${config.electronVersion}（${target}）` }
      const explicitExe = env.DSH_DESKTOP_NODE_EXECUTABLE
      const explicit = explicitExe && existsSync(explicitExe)
        ? inspectRuntime(dirname(explicitExe), { exeName: explicitExe.split(/[\\/]/).pop() })
        : { ok: false }
      if (explicit.ok) return { id, status: 'ok', detail: '复用 DSH 自带的 Electron' }
      return {
        id,
        status: 'missing',
        detail: `没有 ${config.electronVersion} 的运行时（${target}）`,
        fix: { kind: 'auto', action: 'electron', label: `自动下载并安装 Electron ${config.electronVersion}` },
      }
    }
    case 'sources': {
      const setup = join(root, 'setup.ps1')
      const csproj = join(root, 'src', 'FishPet', 'FishPet.csproj')
      if (existsSync(csproj)) return { id, status: 'ok', detail: root }
      if (existsSync(join(root, 'bin', 'FishPet.exe'))) {
        return {
          id,
          status: 'unknown',
          detail: '这里是只有二进制的安装，没有源码：打补丁/编译做不了，但可以直接用已编好的运行时',
        }
      }
      return {
        id,
        status: 'missing',
        detail: `没找到源码树（期望 ${csproj}）`,
        fix: {
          kind: 'auto',
          action: 'clone',
          label: `git clone 到 ${root}`,
          url: LINKS.repo,
          manual: `自己 clone 到 ${root}：git clone ${LINKS.repo} "${root}"`,
        },
      }
    }
    case 'dotnet': {
      const result = capture('dotnet.exe', ['--list-sdks'], { timeoutMs: 8000 })
      if (result.error) {
        return {
          id,
          status: 'missing',
          detail: `跑不了 dotnet（${result.error}）`,
          fix: { kind: 'manual', url: LINKS.dotnet, manual: '下载并安装 .NET 10 SDK（不是 Runtime）', open: null },
        }
      }
      const majors = (result.stdout.match(/^(\d+)\./gm) ?? []).map((line) => Number(line.replace('.', '')))
      const has10 = majors.includes(10)
      if (has10) {
        const version = (result.stdout.match(/^10\.\S+/m) ?? ['10.x'])[0]
        return { id, status: 'ok', detail: `已有 SDK ${version}` }
      }
      return {
        id,
        status: 'missing',
        detail: majors.length ? `只有 SDK ${[...new Set(majors)].join('/')}，没有 10.x` : '没装 .NET SDK',
        fix: {
          kind: 'manual',
          url: LINKS.dotnet,
          manual: '安装 .NET 10 SDK；装完要新开一个终端（PATH 才会更新）',
          command: 'winget install Microsoft.DotNet.SDK.10',
        },
      }
    }
    case 'msvc': {
      const vswhere = join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
      if (!existsSync(vswhere)) {
        return {
          id,
          status: 'missing',
          detail: '没找到 vswhere（大概率没装 Visual Studio 生成工具）',
          fix: {
            kind: 'manual',
            url: LINKS.msvc,
            manual: '安装时勾选「使用 C++ 的桌面开发」',
            command: 'winget install Microsoft.VisualStudio.2022.BuildTools --override "--quiet --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"',
          },
        }
      }
      const result = capture(vswhere, ['-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { timeoutMs: 10000 })
      if (result.status === 0 && result.stdout.trim()) {
        return { id, status: 'ok', detail: result.stdout.trim().split(/\r?\n/)[0] }
      }
      return {
        id,
        status: 'missing',
        detail: '有 Visual Studio，但没有 C++ 生成工具组件',
        fix: { kind: 'manual', url: LINKS.msvc, manual: '在 VS Installer 里补装「使用 C++ 的桌面开发」' },
      }
    }
    case 'sdk': {
      const probe = findSdk(join(root, 'sdk'))
      if (probe.ok && probe.buildable) {
        const version = probe.version ? `Cubism SDK ${probe.version}` : 'Cubism SDK'
        return { id, status: 'ok', detail: `${version}（${probe.dir}）` }
      }
      if (probe.ok) {
        return {
          id,
          status: 'missing',
          detail: `SDK 头文件齐全，但缺 ${probe.arch} 的核心二进制（Live2DCubismCore.dll/.lib）`,
          fix: {
            kind: 'manual',
            url: LINKS.cubismSdk,
            manual: `重新下载完整 SDK（需要 Core/dll/windows/${probe.arch === 'windows-x86' ? 'x86' : 'x86_64'}/），解压到 ${join(root, 'sdk')}`,
            open: join(root, 'sdk'),
          },
        }
      }
      if (probe.zipOnly) {
        return {
          id,
          status: 'missing',
          detail: `找到 SDK 压缩包但还没解压：${probe.candidates[0]}`,
          fix: {
            kind: 'auto',
            action: 'unzip-sdk',
            label: '帮我解压到 sdk/（不会动原压缩包）',
            manual: `或者自己解压到 ${join(root, 'sdk')}`,
          },
        }
      }
      return {
        id,
        status: 'missing',
        detail: `没找到 sdk/**/Core/include/Live2DCubismCore.h`,
        fix: {
          kind: 'manual',
          url: LINKS.cubismSdk,
          manual: `看许可并同意后下载 Cubism SDK for Native，解压到 ${join(root, 'sdk')}（层级不限、zip 直接丢进去也行）`,
          open: join(root, 'sdk'),
        },
      }
    }
    case 'model': {
      const hit = config.modelPath && existsSync(config.modelPath)
        ? config.modelPath
        : findFile(join(root, 'model'), '大肥鱼.model3.json', 8)
      if (hit) return { id, status: 'ok', detail: hit }
      return {
        id,
        status: 'missing',
        detail: '没找到 大肥鱼.model3.json',
        fix: {
          kind: 'manual',
          url: LINKS.model,
          manual: `按 UP 主说明拿到模型，解压到 ${join(root, 'model')}（层级不限）`,
          open: join(root, 'model'),
        },
      }
    }
    case 'patch': {
      const headless = join(root, 'src', 'FishPet', 'Headless.cs')
      const app = join(root, 'src', 'FishPet', 'App.cs')
      const recorder = join(root, 'src', 'FishPet', 'Recorder.cs')
      if (!existsSync(app)) return { id, status: 'unknown', detail: '没有源码，跳过（用别人编好的 headless 版本）' }
      const markerInApp = existsSync(app) && readFileSync(app, 'utf8').includes(PATCH_MARKER)
      const markerInRecorder = existsSync(recorder) && readFileSync(recorder, 'utf8').includes(PATCH_MARKER)
      if (existsSync(headless) && markerInApp && markerInRecorder) {
        return { id, status: 'ok', detail: '已打补丁（Headless.cs + 4 处接缝都在）' }
      }
      return {
        id,
        status: 'missing',
        detail: '源码在，但还没打 headless 补丁',
        fix: { kind: 'auto', action: 'patch', label: '给我打补丁（自动备份，可 -Revert 还原）' },
      }
    }
    case 'build': {
      const layout = runtimeLayout(root)
      const hasRuntime = existsSync(layout.app) || existsSync(layout.headless)
      const hasRenderer = existsSync(layout.renderer)
      if (hasRuntime && hasRenderer) {
        return { id, status: 'ok', detail: `${layout.headless && existsSync(layout.headless) ? 'headless 运行时' : '运行时'} + 渲染器都在` }
      }
      if (hasRenderer && !hasRuntime) {
        // 只有渲染器也够用：画面走 L2DF 帧，工具由内置 JS 运行时提供
        return { id, status: 'ok', detail: `渲染器已就绪（${layout.renderer}）；工具由内置 JS 运行时提供，不需要 .NET 运行时` }
      }
      if (!existsSync(join(root, 'setup.ps1'))) {
        return { id, status: 'unknown', detail: '没有 setup.ps1（二进制安装不需要编译）' }
      }
      const what = [!hasRuntime ? '运行时' : null, !hasRenderer ? '渲染器' : null].filter(Boolean).join(' + ')
      return {
        id,
        status: 'missing',
        detail: `缺 ${what}`,
        fix: { kind: 'auto', action: 'build', label: '跑 setup.ps1 -Check（编译 + 自检，几分钟）' },
      }
    }
    case 'verify': {
      const built = join(root, 'src', 'FishPet', 'bin', 'Release', 'net10.0-windows', 'FishPet.dll')
      if (!existsSync(built)) return { id, status: 'unknown', detail: '还没编译出 FishPet.dll，先做上一步' }
      if (!existsSync(join(pluginPaths.root, 'runtime-patch', 'verify-headless.mjs'))) {
        return { id, status: 'unknown', detail: '插件里没有 verify-headless.mjs' }
      }
      return { id, status: 'missing', detail: '可以跑一次 headless 自检确认通道与租约', fix: { kind: 'auto', action: 'verify', label: '跑自检（约 10 秒）' } }
    }
    default:
      return { id, status: 'unknown', detail: '不认识的步骤' }
  }
}

/**
 * 全量体检。
 *
 * 「必需」怎么算：
 *   · `displayMode: 'electron'` → Electron 是必需的（用户明确要桌面窗口）；
 *   · `runtimeMode: 'native'` 或 `preferLive2D` → 原生相关的步骤是必需的；
 *   · 其余情况**没有必需项**：内置 JS 运行时 + 浏览器页面就能跑，其余都是「想要更好」。
 * @param {any} deps 依赖。
 * @param {(id: string, deps: any) => Promise<any>} [checks] 单步检查器（测试可注入）。
 * @returns {Promise<{ steps: any[], ready: boolean, nextMissing: string | null, skipped: string[], nativeWanted: boolean }>} 结果。
 */
export async function inspectSetup(deps, checks = checkStep) {
  const skipped = loadSkips(deps)
  const steps = []
  for (const id of STEP_ORDER) {
    const step = await checks(id, deps)
    steps.push({ ...step, optional: NATIVE_ONLY_STEPS.includes(id) })
  }
  const nativeWanted = deps.config?.runtimeMode === 'native' || deps.config?.preferLive2D === true
  const electronWanted = deps.config?.displayMode === 'electron'
  const isRequired = (step) => (step.id === 'electron' ? electronWanted : (step.optional && nativeWanted))
  const blocking = steps.filter((step) => step.status !== 'ok' && isRequired(step) && !skipped.includes(step.id))
  const optionalMissing = steps.filter((step) => step.status !== 'ok' && !isRequired(step) && !skipped.includes(step.id))
  return {
    steps,
    ready: blocking.length === 0,
    nextMissing: blocking[0]?.id ?? null,
    skipped,
    nativeWanted,
    electronWanted,
    optionalMissing: optionalMissing.map((step) => step.id),
  }
}

/** 跳过的步骤记哪儿。 */
function skipFile(deps) {
  return join(deps.dirs.data, 'setup-skips.json')
}

/**
 * 读跳过记录。
 * @param {any} deps 依赖。
 * @returns {string[]} 跳过的步骤 id。
 */
export function loadSkips(deps) {
  const value = readJsonSafe(skipFile(deps), [])
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

/**
 * 记一条跳过。
 * @param {any} deps 依赖。
 * @param {string} id 步骤。
 * @returns {boolean} 有没有写进去。
 */
export function addSkip(deps, id) {
  const list = new Set(loadSkips(deps))
  list.add(id)
  try {
    mkdirSync(deps.dirs.data, { recursive: true })
    writeJsonAtomic(skipFile(deps), [...list])
    return true
  } catch {
    return false
  }
}

/**
 * 清掉某步的跳过记录（重新检查通过时）。
 * @param {any} deps 依赖。
 * @param {string} id 步骤。
 */
export function clearSkip(deps, id) {
  const list = loadSkips(deps).filter((item) => item !== id)
  try {
    writeJsonAtomic(skipFile(deps), list)
  } catch { /* 只读环境：跳过记录写不进去，不影响主流程 */ }
}

/**
 * 打开一个 URL 或文件夹（用系统默认程序）。
 *
 * **会真的弹窗**——所以测试和自动化必须关掉它：
 * 设环境变量 `DEEP_PET_NO_OPEN=1`，或者调用方自己注入 opener。
 * （这条是踩过的坑：单元测试里按了 `o`，结果在用户桌面上弹出一堆标签页。）
 * @param {string} target URL 或路径。
 * @param {{ open?: (value: string) => boolean }} [options] 可注入的 opener（测试用）。
 * @returns {boolean} 是否成功发起。
 */
export function openTarget(target, options = {}) {
  if (!target) return false
  if (process.env.DEEP_PET_NO_OPEN === '1') return false
  if (typeof options.open === 'function') return options.open(target) === true
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '', target], { stdio: 'ignore', windowsHide: true, detached: true })
    child.unref()
    return true
  } catch {
    return false
  }
}

/**
 * 执行一个自动动作。
 * @param {string} action 动作名：electron / clone / patch / build / verify。
 * @param {any} deps 依赖。
 * @param {{ say: Function, run: Function, installElectron?: Function }} io 输出与执行器（可注入，便于测试）。
 * @returns {Promise<{ ok: boolean, detail?: string }>} 结果。
 */
export async function runAction(action, deps, io) {
  const { dirs, log } = deps
  const root = dirs.deepfish
  const powershell = 'powershell.exe'
  switch (action) {
    case 'electron': {
      if (!io.installElectron) return { ok: false, detail: '这一版没有提供安装器' }
      io.say('  正在下载 Electron（约 130 MB，只需要一次）…')
      const result = await io.installElectron({
        config: deps.config,
        dirs,
        pluginRoot: deps.pluginRoot,
        log,
        onProgress: (progress) => {
          if (progress.phase === 'download' && progress.percent !== undefined) {
            io.say(`  下载 ${progress.percent}% ${progress.detail ?? ''}`)
          } else if (progress.phase === 'extract') {
            io.say('  解压…')
          }
        },
      })
      return { ok: result.ok === true, detail: result.ok ? result.dir : result.reason }
    }
    case 'unzip-sdk': {
      const found = findSdk(join(root, 'sdk'))
      const archive = found.candidates?.[0]
      if (!archive) return { ok: false, detail: 'sdk/ 里没有找到 SDK 压缩包' }
      const dest = join(root, 'sdk')
      mkdirSync(dest, { recursive: true })
      io.say(`  正在解压 ${archive.split(/[\\/]/).pop()} …`)
      // Windows 自带 bsdtar，能直接解 zip；比 PowerShell 的 Expand-Archive 快且不挑路径
      const code = await io.run('tar.exe', ['-xf', archive, '-C', dest])
      return { ok: code === 0, detail: code === 0 ? `已解压到 ${dest}` : `tar 退出码 ${code}` }
    }
    case 'clone': {
      if (!existsSync(root)) mkdirSync(root, { recursive: true })
      io.say(`  正在 clone 到 ${root} …`)
      const code = await io.run('git.exe', ['clone', '--depth', '1', LINKS.repo, root])
      return { ok: code === 0, detail: code === 0 ? root : `git clone 退出码 ${code}` }
    }
    case 'patch': {
      const script = join(pluginPaths.root, 'runtime-patch', 'apply-runtime-patch.ps1')
      if (!existsSync(script)) return { ok: false, detail: '插件里没有 apply-runtime-patch.ps1' }
      io.say('  正在打补丁（原文件会先备份）…')
      const code = await io.run(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Root', root])
      return { ok: code === 0, detail: code === 0 ? '补丁已应用' : `补丁脚本退出码 ${code}` }
    }
    case 'build': {
      const script = join(root, 'setup.ps1')
      if (!existsSync(script)) return { ok: false, detail: '运行时根目录没有 setup.ps1' }
      io.say('  正在编译（第一次几分钟，输出会刷在下面）…')
      const code = await io.run(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Check'], { cwd: root })
      return { ok: code === 0, detail: code === 0 ? '编译与自检完成' : `setup.ps1 退出码 ${code}` }
    }
    case 'verify': {
      const script = join(pluginPaths.root, 'runtime-patch', 'verify-headless.mjs')
      const builtDir = join(root, 'src', 'FishPet', 'bin', 'Release', 'net10.0-windows')
      if (!existsSync(script) || !existsSync(join(builtDir, 'FishPet.dll'))) {
        return { ok: false, detail: '还没有编译产物，先做「编译」这一步' }
      }
      io.say('  正在跑 headless 自检…')
      const dotnet = capture('dotnet.exe', ['--version'], { timeoutMs: 5000 })
      const code = await io.run(process.execPath, [script, '--runtime', builtDir])
      return { ok: code === 0, detail: code === 0 ? '通道/能力/租约全部通过' : `自检退出码 ${code}（${dotnet.stdout.trim()}）` }
    }
    default:
      return { ok: false, detail: `不认识的动作：${action}` }
  }
}

/** 状态图标。 */
function badge(status) {
  if (status === 'ok') return '[✓]'
  if (status === 'missing') return '[✗]'
  return '[?]'
}

/**
 * 把「还缺什么」压成几行，给桌面卡片/错误信息用。
 * @param {{ steps: any[], skipped: string[] }} report inspectSetup 的结果。
 * @param {number} [limit] 最多列几条。
 * @returns {{ missing: string[], text: string }} 缺的步骤标题与整段文本。
 */
export function describeMissing(report, limit = 3) {
  const required = report.steps
    .filter((step) => step.status !== 'ok' && !step.optional && !report.skipped.includes(step.id))
    .map((step) => STEP_META[step.id]?.title ?? step.id)
  const optional = report.steps
    .filter((step) => step.status !== 'ok' && step.optional && !report.skipped.includes(step.id))
    .map((step) => STEP_META[step.id]?.title ?? step.id)
  if (required.length === 0) {
    return {
      missing: [],
      text: optional.length
        ? `零 exe 模式已经可用（内置 JS 运行时）。\n想要 Live2D 画面再装：${optional.slice(0, limit).join('、')}${optional.length > limit ? '…' : ''}\n\n在插件目录运行：node src/setup-wizard.js`
        : '依赖都齐了。',
    }
  }
  const shown = required.slice(0, limit)
  const more = required.length > shown.length ? `\n…还有 ${required.length - shown.length} 项` : ''
  return {
    missing: required,
    text: `还差 ${required.length} 项准备：\n· ${shown.join('\n· ')}${more}\n\n在插件目录运行：node src/setup-wizard.js（或双击 setup.cmd），我一步一步带你装。`,
  }
}

/**
 * 打印体检表。
 * @param {any} report inspectSetup 的结果。
 * @param {{ say: Function }} io 输出。
 */
export function printReport(report, io = { say: (line) => console.log(line) }) {
  io.say('')
  io.say('DeepFish 首次设置 · 依赖检查')
  io.say('─'.repeat(64))
  report.steps.forEach((step, index) => {
    const meta = STEP_META[step.id] ?? { title: step.id }
    const skipped = report.skipped.includes(step.id) ? '（已跳过）' : ''
    const optional = step.optional && step.status !== 'ok' ? '（可选 · 仅原生模式需要）' : ''
    io.say(`${badge(step.status)} ${String(index + 1).padStart(2)}. ${meta.title}${skipped}${optional}`)
    io.say(`       ${step.detail}`)
  })
  io.say('─'.repeat(64))
  const requiredMissing = report.steps.filter((step) => step.status !== 'ok' && !step.optional && !report.skipped.includes(step.id))
  const optionalMissing = report.steps.filter((step) => step.status !== 'ok' && step.optional && !report.skipped.includes(step.id))
  const electronMissing = report.steps.find((step) => step.id === 'electron' && step.status !== 'ok')
  if (report.ready) {
    io.say('零 exe 模式可用：内置 JS 运行时 + 浏览器页面，不装任何 exe 也能跑。')
    if (electronMissing) {
      io.say('· Electron 没装：桌面悬浮窗用不了，但可以用浏览器打开桌宠页面（地址见日志/data/pet-url.txt）。')
    } else {
      io.say('· Electron 已就绪：会优先用桌面悬浮窗。')
    }
    const rendererReady = report.steps.some((step) => step.id === 'build' && step.status === 'ok')
    if (rendererReady) {
      io.say('· Live2D 画面已就绪（渲染器在位）；剩下这几项只影响 .NET 运行时那套能力。')
    } else if (optionalMissing.length) {
      io.say(`· 想要 Live2D 骨骼画面再装这 ${optionalMissing.length} 项：${optionalMissing.map((step) => STEP_META[step.id]?.title ?? step.id).join('、')}`)
    } else {
      io.say('· 原生运行时也齐了，会自动优先用 Live2D。')
    }
  } else {
    const next = STEP_META[report.nextMissing]?.title ?? report.nextMissing
    io.say(`还差 ${requiredMissing.length} 项必需准备，下一项：${next}`)
    io.say('跑 `node src/setup-wizard.js` 交互式处理，或按下面每一步的说明手动做。')
  }
  io.say('')
}

/**
 * 交互式主循环。
 * @param {{
 *   deps: any,
 *   io: { ask: (q: string) => Promise<string>, say: Function },
 *   run?: Function,
 *   installElectron?: Function,
 *   autoYes?: boolean,
 * }} options 参数。
 * @returns {Promise<{ done: string[], skipped: string[], quit: boolean }>} 结果。
 */
export async function runWizard(options) {
  const { deps, io } = options
  const runner = options.run ?? ((command, args, extra) => runInherit(command, args, extra ?? {}))
  // 测试里必须注入 open（否则会真的在用户桌面上弹标签页/资源管理器）
  const open = options.open ?? ((target) => openTarget(target))
  const checks = options.checks ?? checkStep
  const done = []
  const skipped = []
  let report = await inspectSetup(deps, checks)
  // 默认只装「必需项」（零 exe 模式只要 Electron）；用户想上 Live2D 时再展开可选项
  let includeOptional = options.native === true || report.nativeWanted === true
  for (let guard = 0; guard < 40; guard += 1) {
    const missing = report.steps.filter((step) => step.status !== 'ok' && !report.skipped.includes(step.id))
    const step = missing.find((item) => !item.optional) ?? (includeOptional ? missing[0] : null)
    if (!step) {
      // 必需项都好了：告诉用户零 exe 已经能用，问要不要继续装原生
      const optional = report.steps.filter((item) => item.optional && item.status !== 'ok' && !report.skipped.includes(item.id))
      if (optional.length && !includeOptional && !options.autoYes) {
        io.say('')
        io.say('✓ 零 exe 模式已经可用：装好插件就能跑，内置 JS 运行时会说话、记事、算羁绊。')
        io.say(`  还差 ${optional.length} 项才有 Live2D 骨骼画面：${optional.map((item) => STEP_META[item.id]?.title ?? item.id).join('、')}`)
        const more = (await io.ask('  继续装原生运行时吗？[回车] 继续   [q] 就到这儿 > ')).trim().toLowerCase()
        if (more !== 'q') {
          includeOptional = true
          continue
        }
      }
      break
    }
    const meta = STEP_META[step.id] ?? { title: step.id }
    const index = STEP_ORDER.indexOf(step.id) + 1
    io.say('')
    io.say(`▌ 第 ${index}/${STEP_ORDER.length} 项 · ${meta.title}${step.optional ? '（可选）' : ''}`)
    io.say(`  为什么：${meta.why}`)
    io.say(`  现状：  ${step.detail}`)
    if (meta.weight) io.say(`  代价：  ${meta.weight}`)
    const fix = step.fix ?? {}
    if (fix.manual) io.say(`  怎么做：${fix.manual}`)
    const canAuto = fix.kind === 'auto'
    const choices = []
    choices.push('[回车] 我做好了，重新检查')
    if (canAuto) choices.push('[b] 你来帮我做')
    if (fix.url) choices.push('[o] 打开下载页')
    if (fix.open) choices.push('[f] 打开目标文件夹')
    if (fix.command) choices.push('[c] 显示安装命令')
    choices.push(step.optional ? '[s] 先跳过（不影响使用）' : '[s] 先跳过')
    choices.push('[q] 退出')
    io.say(`  ${choices.join('   ')}`)

    if (options.autoYes && canAuto) {
      io.say('  （--yes）自动执行')
    }
    const answer = options.autoYes && canAuto ? 'b' : (await io.ask('> ')).trim().toLowerCase()
    if (answer === 'q') return { done, skipped, quit: true }
    if (answer === 's') {
      addSkip(deps, step.id)
      skipped.push(step.id)
      report = await inspectSetup(deps, checks)
      continue
    }
    if (answer === 'o' && fix.url) {
      const opened = open(fix.url)
      io.say(opened ? `  已用默认浏览器打开：${fix.url}` : `  打开失败，自己复制一下：${fix.url}`)
      continue
    }
    if (answer === 'f' && fix.open) {
      mkdirSync(fix.open, { recursive: true })
      const opened = open(fix.open)
      io.say(opened ? `  已打开文件夹：${fix.open}` : `  打开失败，自己打开这个文件夹：${fix.open}`)
      continue
    }
    if (answer === 'c' && fix.command) {
      io.say(`  ${fix.command}`)
      continue
    }
    if (answer === 'b' && canAuto) {
      const result = await runAction(fix.action, deps, {
        say: io.say,
        run: runner,
        installElectron: options.installElectron,
      })
      io.say(result.ok ? `  ✓ ${result.detail ?? '做完了'}` : `  ✗ ${result.detail ?? '没成功'}`)
      report = await inspectSetup(deps, checks)
      const after = report.steps.find((item) => item.id === step.id)
      if (after?.status === 'ok') {
        done.push(step.id)
        clearSkip(deps, step.id)
      }
      continue
    }
    // 回车 / 其它：重新检查
    report = await inspectSetup(deps, checks)
    const after = report.steps.find((item) => item.id === step.id)
    if (after?.status === 'ok') {
      io.say('  ✓ 这一项好了')
      done.push(step.id)
      clearSkip(deps, step.id)
    } else if (after) {
      io.say(`  还没好：${after.detail}`)
    }
  }
  printReport(report, io)
  return { done, skipped, quit: false }
}

/** 从 argv 里取开关。 */
function flag(name) {
  return process.argv.includes(name)
}

/**
 * CLI 入口。
 * @returns {Promise<number>} 退出码。
 */
export async function main() {
  const config = {
    runtimeMode: process.env.DEEPFISH_RUNTIME_MODE ?? 'auto',
    electronVersion: process.env.DEEPFISH_ELECTRON_VERSION ?? '39.8.10',
    autoInstallElectron: true,
    modelPath: '',
    runtimeDir: process.env.DEEPFISH_RUNTIME_DIR ?? '',
  }
  const dirs = directories({ runtimeDir: config.runtimeDir })
  const deps = { config, dirs, pluginRoot: pluginPaths.root, log: null, env: process.env }
  try {
    mkdirSync(dirs.data, { recursive: true })
  } catch {
    // 只读/受限环境：检查照跑，只是「跳过记录」存不下来
    console.warn(`（提示）数据目录写不了，跳过的步骤不会被记住：${dirs.data}`)
  }

  if (flag('--json')) {
    const report = await inspectSetup(deps)
    console.log(JSON.stringify(report, null, 2))
    return report.ready ? 0 : 15
  }
  if (flag('--check')) {
    const report = await inspectSetup(deps)
    printReport(report)
    return report.ready ? 0 : 15
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const ask = (question) => new Promise((resolvePromise) => rl.question(question, resolvePromise))
  try {
    const { installElectron } = await import('./electron-provisioner.js')
    console.log('')
    console.log('DeepFish 首次设置向导')
    console.log('一次只问一件事：需要你动手的，我会说清楚点哪里、放到哪个文件夹；')
    console.log('能自动来的（下载 Electron、打补丁、编译、自检），按 b 就交给我。')
    console.log('')
    console.log('先说明一句：这个插件内置了纯 JS 运行时，**不需要任何 DeepFish 的 exe**。')
    console.log('所以默认只装「必需项」（其实只有 Electron）；想要 Live2D 骨骼画面，')
    console.log('再继续装原生运行时那几项（SDK / 模型 / 编译），随时可以补。')
    const result = await runWizard({
      deps,
      io: { ask, say: (line) => console.log(line) },
      installElectron,
      autoYes: flag('--yes'),
      native: flag('--native'),
    })
    if (result.quit) {
      console.log('')
      console.log('好，先到这儿。下次运行 node src/setup-wizard.js 会接着来（跳过的步骤不会再问）。')
      return 0
    }
    return result.done.length || result.skipped.length ? 0 : 0
  } finally {
    rl.close()
  }
}

// 直接运行时才进 CLI（被 import 时不执行）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error('设置向导出错：', error?.message ?? error)
      process.exit(1)
    })
}

export { LINKS }
