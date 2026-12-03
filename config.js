/**
 * DeepFish 桌宠 — 插件配置：默认值 + schemastery schema。
 *
 * **为什么要跨多个解析根去找 schemastery**：本地 `link:` 安装时，profile 的
 * node_modules 里只有一个指向本目录的符号链接，Node 按真实路径解析
 * `import`，所以 `import z from '@deepseek-ai/schemastery'` 在本目录下大概率
 * 找不到——除非插件被装进 DSH 自己的依赖树里。这里按顺序试：
 *   1. 本模块自身的解析根（registry 安装 / 整包放进 DSH 依赖树时可用）
 *   2. DSH profile 目录（$DSH_PROFILE_DIR）——link 安装的常态
 *   3. DSH 安装目录（进程入口所在树）
 * 都找不到就不导出 schema（`Config` 为 undefined），插件照常工作、设置页退化成
 * 不可编辑；这是有意为之的降级，不是错误。
 *
 * 字段用 `.volatile()` 声明：DSH 0.2.x 的 settings 服务只把 volatile 字段投影成
 * 可编辑表单，并支持热更新（见 apply 里的 loader/volatile-update 订阅）。
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'

/** settings 表单里的条目 id（= profile 里的插件条目 id）。 */
export const NAMESPACE = 'deepfish-desktop-pet'

/** 单一默认值来源。改这里就够了。 */
export const DEFAULTS = Object.freeze({
  // —— 生命周期 ——
  autoStart: false,
  startHidden: true,
  showOnAgentStart: false,
  restartOnCrash: true,
  autoInstallElectron: true,
  keepAliveOnPluginReload: true,
  hostLeaseTimeoutMs: 90000,
  preserveDataOnUninstall: true,
  autoMigrate: true,

  // —— 显示层 ——
  /** auto = Electron 能用就用，起不来就退回浏览器页面；browser = 完全不用 Electron。 */
  displayMode: 'auto',
  // —— 运行时 ——
  /** 运行时选择：auto = 有原生 exe 就用，没有就退回内置 JS 运行时（不依赖 exe）。 */
  runtimeMode: 'auto',
  preferLive2D: false,
  electronVersion: '39.8.10',
  electronMirror: '',
  runtimeDir: '',
  legacyDir: '',
  modelPath: '',

  // —— 窗口 / 渲染 ——
  fps: 60,
  scale: 1.5,
  shape: 'small',
  opacity: 1,
  alwaysOnTop: true,
  clickThrough: true,
  hideOnFullscreen: true,
  followMouse: true,
  bubbleScale: 1,
  bottomMode: false,

  // —— 集成 ——
  nativeTools: true,
  eventForwarding: true,
  logLevel: 'info',
})

const SHAPES = ['small', 'chibi', 'full']
const LEVELS = ['error', 'warn', 'info', 'debug']

/** schemastery 的候选解析根，按优先级。 */
function candidateBases() {
  const bases = []
  try {
    bases.push(createRequire(import.meta.url))
  } catch { /* 不会发生 */ }
  for (const dir of [process.env.DSH_PROFILE_DIR, process.env.DSH_HOME]) {
    if (!dir) continue
    try {
      bases.push(createRequire(join(dir, 'package.json')))
    } catch { /* 目录不存在就跳过 */ }
  }
  return bases
}

let cachedSchema // undefined = 还没试过；null = 试过，没有
/**
 * 试着拿到 schemastery 构造函数。
 * @returns {any | null} 构造函数，或 null（不可解析）。
 */
export function loadSchemastery() {
  if (cachedSchema !== undefined) return cachedSchema
  cachedSchema = null
  for (const require of candidateBases()) {
    try {
      const mod = require('@deepseek-ai/schemastery')
      const z = mod?.default ?? mod
      if (typeof z === 'function') {
        cachedSchema = z
        break
      }
    } catch { /* 换下一个根 */ }
  }
  return cachedSchema
}

/**
 * 构造 settings 表单 schema。
 * @returns {any | undefined} schemastery schema；schemastery 不可解析时为 undefined。
 */
export function buildSchema() {
  const z = loadSchemastery()
  if (!z) return undefined
  const D = DEFAULTS
  return z.object({
    autoStart: z.boolean().default(D.autoStart).description('DSH 启动时自动拉起桌宠运行时'),
    startHidden: z.boolean().default(D.startHidden).description('启动后先收起待命，用户叫才出场'),
    showOnAgentStart: z.boolean().default(D.showOnAgentStart).description('Agent 开始时自动出场（与 startHidden 一起决定首屏行为）'),
    restartOnCrash: z.boolean().default(D.restartOnCrash).description('子进程意外退出后自动恢复'),
    autoInstallElectron: z.boolean().default(D.autoInstallElectron).description('缺少 Electron 时自动下载固定版本运行时'),
    keepAliveOnPluginReload: z.boolean().default(D.keepAliveOnPluginReload).description('插件热重载时由新实例接管桌宠，不重启进程'),
    hostLeaseTimeoutMs: z.number().min(10000).max(600000).default(D.hostLeaseTimeoutMs).description('DSH Host 消失后宽限多久让桌宠自行退出（毫秒）'),
    preserveDataOnUninstall: z.boolean().default(D.preserveDataOnUninstall).description('卸载插件时保留用户数据'),
    autoMigrate: z.boolean().default(D.autoMigrate).description('首次启动时自动从旧 DeepFish 安装目录迁移运行时与用户数据'),

    displayMode: z.union(['auto', 'electron', 'browser']).default(D.displayMode)
      .description('auto=Electron 能用就用、起不来退回浏览器页面；electron=只用 Electron；browser=完全不用 Electron（浏览器打开本机页面）'),
    runtimeMode: z.union(['auto', 'native', 'web', 'renderer']).default(D.runtimeMode)
      .description('auto=有原生运行时就用、没有就退回内置 JS 运行时（不依赖 exe）；native=只用原生；web=只用内置 JS；renderer=只驱动 l2d-render.exe'),
    preferLive2D: z.boolean().default(D.preferLive2D)
      .description('auto 模式下：如果只有渲染器没有原生运行时，优先出 Live2D 画面（代价是没有工具与事件）'),
    electronVersion: z.string().pattern(/^\d+\.\d+\.\d+$/).default(D.electronVersion).description('插件管理的 Electron 精确版本'),    electronMirror: z.string().default(D.electronMirror).description('Electron 下载镜像前缀，留空用内置列表'),
    runtimeDir: z.string().default(D.runtimeDir).description('DeepFish 运行时目录，留空用 <DSH_HOME>/deepfish/runtime/deepfish'),
    legacyDir: z.string().default(D.legacyDir).description('旧 DeepFish 安装目录，用于首次迁移；留空自动探测'),
    modelPath: z.string().default(D.modelPath).description('Live2D 模型路径，留空在模型目录里自动找'),

    fps: z.union([30, 60]).default(D.fps).description('渲染帧率'),
    scale: z.number().min(0.5).max(2).default(D.scale).description('显示大小倍数'),
    shape: z.union(SHAPES).default(D.shape).description('体型：small 小只 / chibi Q 版 / full 全身'),
    opacity: z.number().min(0.2).max(1).default(D.opacity).description('窗口不透明度'),
    alwaysOnTop: z.boolean().default(D.alwaysOnTop).description('始终置顶'),
    clickThrough: z.boolean().default(D.clickThrough).description('默认鼠标穿透，只在角色不透明处接收鼠标'),
    hideOnFullscreen: z.boolean().default(D.hideOnFullscreen).description('别的程序全屏时藏起来'),
    followMouse: z.boolean().default(D.followMouse).description('视线跟随鼠标'),
    bubbleScale: z.number().min(0.5).max(2).default(D.bubbleScale).description('气泡缩放'),
    bottomMode: z.boolean().default(D.bottomMode).description('桌面置底模式（贴着壁纸层）'),

    nativeTools: z.boolean().default(D.nativeTools).description('注册 DSH 原生工具（不再需要 MCP）'),
    eventForwarding: z.boolean().default(D.eventForwarding).description('把 Agent 工作事件转发给桌宠'),
    logLevel: z.union(LEVELS).default(D.logLevel).description('日志级别'),
  })
}

/** 导出给 Loader 的 schema；schemastery 不可解析时为 undefined（Loader 会原样传递 config）。 */
export const Config = buildSchema()

/**
 * 去掉 volatile 包装，拿到普通 JSON 值。
 * @param {unknown} value 可能是 Volatile<T>，也可能是普通值。
 * @returns {any} 普通值。
 */
export function unwrap(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * 把插件 config（可能全是 volatile 引用）拍成一份普通对象，缺失项补默认值。
 * @param {Record<string, unknown> | undefined} config 插件 config。
 * @returns {typeof DEFAULTS} 普通对象快照。
 */
export function snapshot(config) {
  const out = { ...DEFAULTS }
  if (config && typeof config === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      const value = unwrap(config[key])
      if (value !== undefined) out[key] = value
    }
  }
  return out
}

/**
 * 跨字段校验：schema 表达不了的规则。返回问题列表（空 = 通过）。
 * @param {typeof DEFAULTS} value 配置快照。
 * @returns {string[]} 人话问题描述。
 */
export function validateConfig(value) {
  const problems = []
  if (value.hostLeaseTimeoutMs > 600000) problems.push('hostLeaseTimeoutMs 不能超过 10 分钟')
  if (value.startHidden && value.showOnAgentStart) {
    // 两者同时为真并不矛盾（收着待命，但 Agent 一开始就出场），只是要说明白。
    problems.push('startHidden 与 showOnAgentStart 同时开启：启动后会在第一个 Agent 事件时出场')
  }
  if (value.scale < 0.5 || value.scale > 2) problems.push('scale 只在 0.5–2 之间')
  return problems
}
