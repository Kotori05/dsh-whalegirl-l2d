/**
 * 路径解析：插件包内路径、DSH 数据目录、运行时目录。
 *
 * 数据放在 DSH_HOME 下，插件升级不覆盖：
 *   <DSH_HOME>/deepfish/data/        settings.json / api.json / affection.json / memory*.json 等
 *   <DSH_HOME>/deepfish/runtime/     插件管理的运行时（Electron、DeepFish 运行时）
 *   <DSH_HOME>/deepfish/logs/        轮转日志
 *
 * **为什么 DeepFish 运行时的根目录也放 DSH_HOME**：现有 FishPet.exe 用
 * `Places.FindRoot()` 从可执行文件往上找同时含 `renderer/` 和 `model/` 的目录，
 * 并把 settings.json、api.json、affection.json、memory.json 都写在那个根目录里。
 * 把整个运行时根目录搬进 DSH_HOME，既满足“插件升级不覆盖用户数据”，又不需要
 * 为了数据位置去改 C#——这是最省事、也最不会出错的做法。
 */
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本文件所在目录（<plugin>/src）。 */
export const SRC_DIR = dirname(fileURLToPath(import.meta.url))
/** 插件包根目录。 */
export const PLUGIN_ROOT = resolve(SRC_DIR, '..')

/** DSH 家目录：环境变量优先，其次 ~/.dsh。 */
export function dshHome() {
  return process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
}

/**
 * 目录里有没有运行时资产（任一即可）。
 * @param {string} dir 目录。
 * @returns {boolean} 是否像运行时根目录。
 */
export function hasRuntimeAssets(dir) {
  return ['model', 'sdk', 'renderer', 'bin', 'src'].some((part) => existsSync(join(dir, part)))
}

/**
 * 运行时根目录在哪。顺序：
 *   1. 配置里的 `runtimeDir`（显式指定优先）
 *   2. **插件自己的 `runtime/`**（带上资产就能整包搬走，换机器不改配置）
 *   3. `<DSH_HOME>/deepfish/runtime/deepfish`（默认，数据与代码分开）
 * @param {{ runtimeDir?: string, pluginRoot?: string }} [options] 配置覆盖项（pluginRoot 仅测试用）。
 * @returns {string} 运行时根目录。
 */
export function resolveRuntimeRoot(options = {}) {
  if (options.runtimeDir) return resolve(options.runtimeDir)
  const local = join(options.pluginRoot ?? PLUGIN_ROOT, 'runtime')
  if (hasRuntimeAssets(local)) return local
  return join(dshHome(), 'deepfish', 'runtime', 'deepfish')
}

/**
 * 一次性算出所有目录，避免各模块各自拼路径。
 * @param {{ runtimeDir?: string }} [options] 配置里的覆盖项。
 * @returns {{ dshHome: string, root: string, data: string, runtime: string, logs: string, electron: string, deepfish: string, control: string, lease: string }} 目录表。
 */
export function directories(options = {}) {
  const home = dshHome()
  const root = join(home, 'deepfish')
  const runtime = join(root, 'runtime')
  return {
    dshHome: home,
    root,
    data: join(root, 'data'),
    runtime,
    logs: join(root, 'logs'),
    electron: join(runtime, 'electron'),
    deepfish: resolveRuntimeRoot(options),
    control: join(root, 'control.json'),
    lease: join(root, 'lease.json'),
  }
}

/** 插件包内路径。 */
export const pluginPaths = Object.freeze({
  root: PLUGIN_ROOT,
  index: join(PLUGIN_ROOT, 'index.js'),
  desktop: join(PLUGIN_ROOT, 'desktop'),
  desktopMain: join(PLUGIN_ROOT, 'desktop', 'main.js'),
  desktopPreload: join(PLUGIN_ROOT, 'desktop', 'preload.js'),
  ui: join(PLUGIN_ROOT, 'ui'),
  runtime: join(PLUGIN_ROOT, 'runtime'),
})

/**
 * 运行时里各子程序的位置（按现有 DeepFish 布局）。
 * @param {string} root 运行时根目录。
 * @param {string} [modelPath] 显式指定的模型文件。
 * @returns {{ app: string, mcp: string, renderer: string, model: string | null }} 子程序路径。
 */
export function runtimeLayout(root, modelPath) {
  return {
    app: join(root, 'bin', 'FishPet.exe'),
    /** 打过补丁的 headless 运行时（存在就优先用它）。 */
    headless: join(root, 'bin', 'DeepFish.Runtime.exe'),
    mcp: join(root, 'bin', 'FishPet.Mcp.exe'),
    renderer: join(root, 'renderer', 'build', 'Release', 'l2d-render.exe'),
    model: modelPath && existsSync(modelPath) ? modelPath : findModel(root),
  }
}

export const DEEPFISH_MODEL_FILENAME = '大肥鱼.model3.json'

/**
 * 在 model/ 下递归查找大肥鱼模型。
 * @param {string} root 运行时根目录。
 * @returns {string | null} 模型路径。
 */
export function findModel(root) {
  const folder = join(root, 'model')
  if (!existsSync(folder)) return null
  const stack = [folder]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name === DEEPFISH_MODEL_FILENAME) return full
    }
  }
  return null
}
