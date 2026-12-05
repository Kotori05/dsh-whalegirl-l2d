/**
 * DeepFish 桌宠 —— DSH 单插件包的 Host half。
 *
 * 一个插件包同时提供（任务书 §6.1）：
 *   - DSH 原生工具（不再需要 `dafeiyu-mcp` / `FishPet.Mcp.exe`）
 *   - Agent 工作事件联动（不再需要 `dafeiyu-hooks`）
 *   - Electron 桌面窗口的子进程管理（含运行时自动供给）
 *   - Mochi2D 模型导入与资源服务
 *   - 用户配置、数据迁移与诊断
 *
 * 生命周期（任务书 §2.2）：
 *   apply() 立即返回，不在启动路径上等下载/启动；真正的初始化在后台跑，
 *   失败只把状态标成 `runtime-unavailable` / `failed`，绝不让 DSH 启动失败。
 *   卸载时清掉自己的定时器、订阅和控制通道，但**不**误杀电子/J 运行时
 *   （Host Lease 会把它们收走，插件热重载也能接管）。
 */
import { Config, DEFAULTS, NAMESPACE, snapshot, validateConfig } from './config.js'
import { directories, pluginPaths } from './src/paths.js'
import { createLogger } from './src/logging.js'
import { ControlServer } from './src/control-server.js'
import { EventBridge } from './src/event-bridge.js'
import { RuntimeFacade } from './src/runtime-facade.js'
import { RuntimeSupervisor } from './src/runtime-supervisor.js'
import { WebRuntime } from './src/web-runtime.js'
import { readJsonSafe, writeJsonAtomic } from './src/atomic.js'
import { registerWebDisplay } from './src/web-display.js'
import { registerTools } from './src/tool-adapter.js'
import { migrate } from './src/data-migration.js'
import { describeMissing, hasMochiRuntime, inspectSetup, LINKS } from './src/setup-wizard.js'
import { locateModel, resolveModelFile, supplementaryModelFiles, toModelUrl } from './src/model-library.js'
import { createModelImportHandler } from './src/model-import-request.js'
import * as diagnostics from './src/diagnostics.js'
import { TOOL_SCHEMAS } from './src/tool-schemas.js'
import { OUTFIT_EXPRESSIONS } from './src/visual.js'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import manifest from './package.json' with { type: 'json' }

/** Cordis 插件名。 */
export const name = 'deepfish-desktop-pet'
/** 需要的服务：没有 tools 就不挂载（本插件的核心之一就是注册工具）。 */
export const inject = ['tools']
export { Config }

/**
 * 插件入口。
 * @param {any} ctx Cordis 上下文。
 * @param {any} rawConfig 插件配置（字段可能是 volatile 引用）。
 * @returns {() => void} 卸载钩子。
 */
export function apply(ctx, rawConfig) {
  /** 配置快照：每次读都是最新的（volatile 引用就地更新）。 */
  const getConfig = () => {
    const value = snapshot(rawConfig)
    return value
  }

  const initial = getConfig()
  const problems = validateConfig(initial)
  const dirs = directories(initial)
  const logger = createLogger({
    dir: dirs.logs,
    level: initial.logLevel,
    tag: 'deepfish',
    console: process.env.DEEPFISH_VERBOSE === '1',
  })
  logger.info('插件加载', { version: manifest.version, node: process.versions.node, profile: process.env.DSH_PROFILE ?? null })
  for (const problem of problems) logger.warn('配置提醒：', problem)
  for (const directory of [dirs.data, dirs.runtime, dirs.logs, dirs.deepfish]) {
    try {
      mkdirSync(directory, { recursive: true })
    } catch (error) {
      logger.error('建目录失败', directory, error?.message)
    }
  }

  // 纯 JS 运行时：没有原生 exe 时也能说话、记事、算羁绊、跑番茄钟
  const webRuntime = new WebRuntime({
    dirs, log: logger, config: getConfig,
    canAutoplay: () => visible && !closed && !requestedMode &&
      (presentation.mode !== 'embedded' || webAvailable()),
  }).load()
  const nonce = randomBytes(16).toString('hex')
  const web = ctx.get?.('webServer')
  const connection = ctx.get?.('connection')
  const clientModules = ctx.get?.('clientModules')
  const presentationFile = join(dirs.data, 'presentation.json')
  const saved = readJsonSafe(presentationFile, {})
  let presentation = {
    mode: web && connection && saved?.mode === 'embedded' ? 'embedded' : 'desktop',
    layer: saved?.layer === 'below' ? 'below' : 'top',
  }
  let webOwner = null
  let webOwnerAt = 0
  let requestedMode = null
  let presentationQueue = Promise.resolve()
  let visible = !webRuntime.state().hidden
  const webAvailable = () => Boolean(web && connection && webOwner && Date.now() - webOwnerAt < 8000)
  const presentationState = () => ({
    ...presentation,
    display: supervisor.state.display,
    desktopReady: supervisor.state.phase === 'running' && supervisor.state.electron.ready && supervisor.state.electron.running,
    windowVisible: server.lastState?.visible === true && Date.now() - server.lastState.at < 10000,
    available: webAvailable(),
    webClientRegistered: clientModules?.clientPath('dsh-whalegirl-l2d') !== undefined,
    visible,
    switching: requestedMode !== null,
  })

  /** 桌宠运行时不可用时给模型的提示语。 */
  const runtimeHint = () => {
    const state = supervisor?.state
    if (!state) return '桌宠还在启动'
    if (state.phase === 'runtime-unavailable') return '桌宠的 Electron 运行时还没准备好（首次使用要下载，见 DSH 设置页或诊断报告）'
    return '桌宠没有在运行'
  }

  const selectionFile = join(dirs.data, 'live2d-model.json')
  let importedModelPath = readJsonSafe(selectionFile)?.modelPath
  let cachedModel = null
  let cachedModelKey = ''
  let modelCheckedAt = -Infinity
  let modelRevision = 0
  const customModelsAllowed = () => getConfig().allowCustomModels === true
  function currentModel() {
    const custom = customModelsAllowed()
    const modelPath = (custom ? importedModelPath : null) ?? getConfig().modelPath
    const key = JSON.stringify([dirs.deepfish, modelPath, custom])
    if (key === cachedModelKey && (cachedModel || Date.now() - modelCheckedAt < 4000)) return cachedModel
    cachedModelKey = key
    modelCheckedAt = Date.now()
    const previousManifest = cachedModel?.modelJson
    try {
      cachedModel = locateModel({ root: dirs.deepfish, modelPath, standardOnly: !custom })
    } catch (error) {
      logger.warn('模型扫描失败', error?.message)
      cachedModel = null
    }
    if (cachedModel?.modelJson !== previousManifest) modelRevision += 1
    return cachedModel
  }

  const modelImport = createModelImportHandler({
    dataDir: dirs.data,
    log: logger,
    enabled: customModelsAllowed,
    activate({ modelPath }) {
      writeJsonAtomic(selectionFile, { modelPath })
      importedModelPath = modelPath
      cachedModelKey = ''
      pushUi({ type: 'live2d-model-changed' })
    },
  })

  const server = new ControlServer({
    log: logger,
    uiDir: pluginPaths.ui,
    controlFile: dirs.control,
    getConfig,
    // 页面只拿到必要的可视状态，不暴露记忆正文、Token 或内部路径。
    getUiConfig: async () => {
      try {
        const current = await runtime.state()
        const wearing = current?.wearing ?? current?.outfit ?? []
        return {
          shape: current?.shape ?? 'small',
          scale: Number(current?.scale) || 1,
          outfit: Array.isArray(wearing) ? wearing : [],
          wearing: Array.isArray(wearing) ? wearing : [],
          temporary_outfit: runtime.isWeb ? webRuntime.temporaryOutfit : [],
          bubble_scale: current?.bubble_scale ?? current?.bubbleScale ?? getConfig().bubbleScale ?? 1,
          bubble_seconds: current?.bubble_seconds ?? current?.bubbleSeconds ?? getConfig().bubbleSeconds ?? 0,
          fps: current?.fps ?? getConfig().fps,
          follow_mouse: current?.follow_mouse ?? getConfig().followMouse,
          tex_scale: current?.tex_scale,
        }
      } catch {
        return { shape: 'small', scale: 1, outfit: [], wearing: [] }
      }
    },
    nonce,
    getPresentation: presentationState,
    setPresentation,
    onInput: (input) => void forwardInput(input),
    onLog: (entry) => logger.debug('electron', entry),
    onControl: async (payload) => {
      // 页面提交完整服装列表；这里转成统一的增量 wear/remove 工具参数。
      try {
        if (payload?.playSkit === true) {
          const result = await runtime.call('coax', { stage: 6 })
          return !result?.isError
        }
        if (Array.isArray(payload?.wearing)) {
          const current = await runtime.state()
          const previous = new Set(current?.wearing ?? current?.outfit ?? [])
          const allowed = new Set(Object.keys(OUTFIT_EXPRESSIONS))
          const next = [...new Set(payload.wearing.map(String).filter((item) => allowed.has(item)))]
          const desired = new Set(next)
          const wear = next.filter((item) => !previous.has(item))
          const remove = [...previous].filter((item) => allowed.has(item) && !desired.has(item))
          if (wear.length || remove.length) {
            const result = await runtime.call('dress', { wear, remove })
            if (result?.isError) throw new Error('服装状态更新失败')
          }
        }
        const settings = {}
        if (['small', 'chibi', 'full'].includes(payload?.shape)) settings.shape = payload.shape
        if (Number.isFinite(payload?.scale)) settings.scale = Math.min(2, Math.max(0.5, payload.scale))
        if (Object.keys(settings).length) {
          const result = await runtime.call('update_settings', settings)
          if (result?.isError) throw new Error('体型/大小设置更新失败')
        }
        const updated = await runtime.state()
        const wearing = updated?.wearing ?? updated?.outfit ?? []
        pushUi({
          type: 'config',
          config: {
            shape: updated?.shape ?? settings.shape,
            scale: updated?.scale ?? settings.scale,
            outfit: Array.isArray(wearing) ? wearing : [],
            wearing: Array.isArray(wearing) ? wearing : [],
          },
        })
        return true
      } catch (error) {
        logger.warn('面板操作失败', error?.message ?? String(error))
        return false
      }
    },
    onState: (state) => {
      logger.debug('electron 状态', state)
    },
    onQuitRequest: (reason) => void userQuit(reason),
    // spawn 成功不代表窗口起来了：只有握手才算真的就绪
    onHello: (hello) => supervisor.markElectronReady(hello),
    // 浏览器显示时，地址里要带运行时模式（页面据此决定画帧还是画矢量角色）
    getMode: () => supervisor?.state?.mode ?? 'web',
    getFrames: () => supervisor?.state?.hasFrames === true,
    getModelInfo: () => {
      const model = currentModel()
      const assets = { runtimeAvailable: hasMochiRuntime(), revision: modelRevision }
      if (!model) return { ...assets, available: false }
      return {
        ...assets,
        available: true,
        name: model.name,
        manifest: toModelUrl(model.dir, model.modelJson),
        ...supplementaryModelFiles(model),
      }
    },
    resolveModelFile: (relative, revision) => {
      const model = currentModel()
      return model && (revision == null || revision === String(modelRevision)) ? resolveModelFile(model.dir, relative) : null
    },
  })

  const supervisor = new RuntimeSupervisor({
    getPresentation: () => requestedMode ?? presentation.mode,
    getConfig,
    dirs,
    pluginRoot: pluginPaths.root,
    pluginDesktopDir: pluginPaths.desktop,
    log: logger,
    server,
  })

  /** 工具/事件只认这个门面：内部决定走原生 HTTP 还是内置 JS 运行时。 */
  // 「叫她」= 有工具调用时才拉起桌宠（autoStart=false 时生效）。
  // 加载/待机阶段一个子进程都不起，避免桌宠的恶性 bug 连累 DSH 启动。
  const PET_ON_DEMAND = new Set(['say', 'show', 'dress', 'coax', 'focus', 'look_in_mirror', 'update_settings'])
  let startingPet = null
  async function ensureRunning() {
    if (closed) return
    const phase = supervisor?.state?.phase
    if (phase === 'running') return
    if (phase === 'starting' || phase === 'provisioning') {
      await supervisor.startPromise
      return
    }
    if (!startingPet) {
      logger.info('按需拉起桌宠', { phase })
      startingPet = Promise.resolve()
        // 暂停过就走 resume（会清 paused 标记），否则正常 start
        .then(() => server?.resetUiEvents?.())
        .then(() => (supervisor.paused ? supervisor.resume() : supervisor.start()))
        .catch((error) => { logger.warn('桌宠启动失败，保持待机', error?.message ?? String(error)) })
        .finally(() => { startingPet = null })
    }
    await startingPet
  }

  const runtime = new RuntimeFacade({
    log: logger,
    webRuntime,
    async beforeCall(name) {
      if (PET_ON_DEMAND.has(name)) await ensureRunning()
    },
    getMode: () => 'web',
  })

  webRuntime.on('bubble', (event) => pushUi({ type: 'bubble', text: event.text, seconds: event.seconds }))
  webRuntime.on('mood', (event) => pushUi({ type: 'mood', mood: event.mood, seconds: event.seconds }))
  webRuntime.on('performance', (event) => pushUi(event))
  webRuntime.on('temporary-outfit', ({ wearing }) => pushUi({ type: 'temporary-outfit', wearing }))
  webRuntime.on('hidden', (event) => pushUi({ type: 'visible', value: event.value !== true }))
  webRuntime.on('quit', () => pushUi({ type: 'quit' }))
  webRuntime.on('resize', () => {
    const { shape, scale, wearing, fps, follow_mouse, tex_scale, bubble_seconds, bubble_scale } = webRuntime.state()
    pushUi({ type: 'config', config: { shape, scale, wearing, fps, follow_mouse, tex_scale, bubble_seconds, bubble_scale } })
  })

  const bridge = new EventBridge({
    ctx,
    log: logger,
    getConfig,
    sendEvent: async (eventName, vars) => {
      if (!getConfig().eventForwarding) return null
      if (!runtime.ready) return null
      return runtime.sendEvent(eventName, vars)
    },
  })

  let toolsHandle = null
  let closed = false
  let bootstrapPromise = null
  let lastConfigJson = JSON.stringify(initial)
  let quitTimer = null

  function setPresentation(payload) {
    const task = presentationQueue.then(async () => {
      const { mode = presentation.mode, layer = presentation.layer } = payload ?? {}
      if (closed || !['desktop', 'embedded'].includes(mode) || !['top', 'below'].includes(layer)) {
        return { ok: false, reason: '无效的显示模式或层级' }
      }
      if (mode === 'embedded' && !webAvailable()) return { ok: false, reason: '请先打开 DSH 网页' }
      const restoreDesktop = payload?.mode === 'desktop' && supervisor.state.display !== 'electron'
      try {
        if (mode !== presentation.mode || restoreDesktop) {
          requestedMode = mode
          const result = await supervisor.switchPresentation(mode)
          if (!result.ok) return result
          await runtime.call('show', {}).catch((error) => logger.debug('同步出场状态失败', error?.message))
          pushUi({ type: 'visible', value: true })
        }
        presentation = { mode, layer }
        writeJsonAtomic(presentationFile, presentation)
        return { ok: true, ...presentationState(), switching: false }
      } catch (error) {
        logger.warn('切换显示方式失败', error?.message ?? String(error))
        return { ok: false, reason: '显示设置未能保存' }
      } finally {
        requestedMode = null
      }
    })
    presentationQueue = task.catch(() => undefined)
    return task
  }

  if (web && connection && initial.nativeTools !== false) ctx.effect(() => ctx.tools.register({
    name: 'deepfish_presentation',
    deferLoading: true,
    description: '查询或更改 DeepFish 的显示模式和网页层级。省略参数只查询。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['desktop', 'embedded'], description: '独立悬浮或网页内嵌。内嵌需要已打开的 DSH 网页。' },
        layer: { type: 'string', enum: ['top', 'below'], description: '内嵌时置于最上层，或置于对话文字下方、背景上方。' },
      },
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      if (args?.mode === undefined && args?.layer === undefined) return presentationState()
      return setPresentation(args)
    },
  }), 'DeepFish presentation tool')

  function live2dSetup() {
    return {
      model: currentModel()?.name ?? null,
      importEnabled: customModelsAllowed(),
      modelSource: LINKS.model,
      modelDir: join(dirs.deepfish, 'model'),
      runtimeAvailable: hasMochiRuntime(),
    }
  }

  if (web && connection) ctx.effect(() => registerWebDisplay({
    web, connection, server, setPresentation, importModel: modelImport,
    async quitEmbedded(client) {
      if (closed || requestedMode || presentation.mode !== 'embedded' || supervisor.state.display !== 'embedded' ||
          client !== webOwner || !webAvailable()) return { ok: false, reason: '内嵌窗口未激活' }
      const result = await userQuit('embedded-menu')
      return result.ok ? { ok: true } : { ok: false, reason: '桌宠未能退出' }
    },
    async getState(client, active) {
      if (typeof client === 'string' && /^[a-z0-9-]{16,80}$/i.test(client)) {
        if (active && (!webAvailable() || client === webOwner)) {
          webOwner = client
          webOwnerAt = Date.now()
        } else if (!active && client === webOwner) {
          webOwner = null
        }
      }
      return {
        ...presentationState(),
        owner: client === webOwner && webAvailable(),
        running: supervisor.state.phase === 'running' && supervisor.state.display === 'embedded',
        frames: supervisor.state.hasFrames,
        outfitItems: Object.keys(OUTFIT_EXPRESSIONS),
        live2dSetup: active && client === webOwner && webAvailable() ? live2dSetup() : null,
        config: client === webOwner && webAvailable() && supervisor.state.display === 'embedded' && !requestedMode ? await server.getUiConfig() : null,
      }
    },
  }), 'DeepFish web display route')

  /**
   * 推一条 UI 事件给桌面页面（气泡、显隐、状态、退出）。
   * @param {{ type: string, [key: string]: any }} event 事件。
   */
  function pushUi(event) {
    if (event.type === 'visible') visible = event.value !== false
    if (event.type === 'quit') visible = false
    try {
      server.pushUiEvent(event)
    } catch (error) {
      logger.debug('推 UI 事件失败', error?.message)
    }
  }

  /**
   * 工具调用成功后的桌面联动（纯本地，不产生模型调用）。
   * @param {string} toolName 工具名。
   * @param {any} args 参数。
   */
  function onToolSuccess(toolName, args) {
    if (toolName === 'say' && args && typeof args.text === 'string') {
      if (!runtime.isWeb) pushUi({ type: 'bubble', text: args.text })
      return
    }
    if (toolName === 'show') {
      pushUi({ type: 'visible', value: true })
      if (presentation.mode === 'desktop' && supervisor.state.display === 'browser' &&
          getConfig().displayMode !== 'browser' && !supervisor.integrity?.low && !requestedMode) {
        void setPresentation({ mode: 'desktop' })
      }
      return
    }
    if (toolName === 'hide') {
      pushUi({ type: 'visible', value: false })
      return
    }
    if (toolName === 'quit') {
      pushUi({ type: 'quit' })
      if (supervisor.state.display === 'embedded') void userQuit('embedded-tool')
    }
  }

  /**
   * 把 Electron 传来的交互转给运行时。
   * @param {any} input 交互事件。
   */
  function forwardInput(input) {
    if (input && typeof input === 'object') webRuntime.noteInput(input)
  }

  /** 桌面或内嵌菜单主动退出后，保留工具和配置以供下次出场。 */
  async function userQuit(reason) {
    logger.info('用户主动退出桌宠', reason)
    if (quitTimer) clearTimeout(quitTimer)
    return supervisor.pause(`user:${reason}`)
  }

  /**
   * 后台初始化：迁移 → 控制通道 → 工具 → 事件桥 → 进程树。
   * @returns {Promise<void>} 完成。
   */
  async function bootstrap() {
    try {
      // 工具注册放在启动之前：待机时也有入口（叫她才能拉起）
      if (initial.nativeTools !== false) {
        toolsHandle = registerTools({
        ensure: (name) => (PET_ON_DEMAND.has(name) ? ensureRunning() : undefined),
          ctx,
          schemas: TOOL_SCHEMAS,
          backend: runtime,
          log: logger,
          dataDir: dirs.data,
          getAttachments: () => ctx.get?.('attachments') ?? null,
          runtimeHint,
          onToolSuccess,
        })
      }


      // 1) 数据迁移（只复制、不删除；目标已存在就跳过）
      if (initial.autoMigrate !== false) {
        try {
          const result = await migrate({ config: initial, dirs, pluginRoot: pluginPaths.root, log: logger })
          if (result.migrated) logger.info('已迁移旧数据', { legacy: result.legacy })
          for (const problem of result.report.problems) logger.warn('迁移提醒：', problem)
        } catch (error) {
          logger.error('迁移失败（旧数据没动）', error?.message)
        }
      }

      // 1.5) 完整性检查：低完整性令牌下 Electron 起不来，早点说清楚
      try {
        const integrity = diagnostics.detectIntegrity()
        // 告诉 supervisor：低完整性就别去下载 Electron 了，直接走浏览器显示
        supervisor.setIntegrity(integrity)
        if (integrity.low) {
          logger.warn('当前进程是低完整性（Low Mandatory Level）：Electron 桌面窗口大概率起不来，将直接使用浏览器显示。'
            + '请把插件与 DSH 放在普通目录、用普通终端启动 DSH。', integrity)
          pushUi({
            type: 'status',
            text: '当前环境跑不了桌面窗口',
            hint: 'DSH 运行在低完整性（沙箱）进程里，Electron 会被系统挡下。\n我会改用浏览器页面显示桌宠（地址见日志或 data/pet-url.txt）。\n想要悬浮窗，请把插件放到普通目录、用普通终端启动 DSH。',
            show: true,
          })
        }
      } catch (error) {
        logger.debug('完整性探测失败', error?.message)
      }

      // 2) 控制通道
      await server.listen()

      // 3) 先按静态表注册工具：运行时没起来时模型也能看到完整工具清单
      // 4) 事件桥
      if (initial.eventForwarding !== false) bridge.start()

      // 5) 进程树
      if (initial.autoStart === false) {
        logger.info('autoStart=false，跳过自动启动')
        supervisor.setPhase('stopped', 'autoStart=false')
        return
      }
      server?.resetUiEvents?.()  // 启动前清掉上次残留的 UI 事件（尤其 quit）
      const result = await supervisor.start()
      if (!result.ok) {
        logger.warn('运行时没有完全起来', result.reason)
        // 把「到底还缺什么」摊到桌面上，并指到设置向导
        try {
          const report = await inspectSetup({
            config: initial,
            dirs,
            pluginRoot: pluginPaths.root,
            log: logger,
            env: process.env,
          })
          const summary = describeMissing(report)
          logger.info('依赖检查', summary.missing)
          pushUi({ type: 'status', text: '桌宠还差一些准备', hint: summary.text, show: true })
        } catch (error) {
          logger.debug('依赖检查失败', error?.message)
        }
        return
      }
      if (closed) return

    } catch (error) {
      logger.error('初始化失败', error?.message ?? error)
      supervisor.setPhase('failed', error?.message ?? String(error))
    }
  }

  /**
   * 配置热更新：DSH 的 settings 服务写的是 volatile 引用，就地更新后这里收到通知。
   * @param {readonly (readonly string[])[]} paths 变动的路径。
   */
  async function onConfigChanged(paths) {
    try {
      const next = getConfig()
      const json = JSON.stringify(next)
      if (json === lastConfigJson) return
      const previous = JSON.parse(lastConfigJson)
      lastConfigJson = json
      logger.info('配置已更新', paths?.map((path) => path.join('.')).join(',') ?? '')
      await supervisor.applyConfig(next, previous)
      if (next.nativeTools === false && toolsHandle) {
        toolsHandle.dispose()
        toolsHandle = null
      }
      if (next.eventForwarding === false) bridge.dispose()
      else if (!bridge.started) bridge.start()
    } catch (error) {
      logger.warn('应用配置失败', error?.message)
    }
  }

  // —— 订阅与清理 ——
  ctx.effect(() => {
    const offVolatile = ctx.on('loader/volatile-update', (paths) => void onConfigChanged(paths))
    return () => {
      try {
        offVolatile?.()
      } catch { /* ignore */ }
    }
  }, 'deepfish.config-watch')

  ctx.effect(() => {
    const offUserQuit = supervisor.on('user-quit', () => {
      logger.info('桌宠被用户关掉；按配置决定是否自动复活')
      if (getConfig().restartOnCrash === false) {
        supervisor.setPhase('stopped', '用户退出')
      }
    })
    const offState = supervisor.on('state', (state) => {
      webRuntime.performance.setEnabled(state.mode === 'web' && state.phase === 'running')
      // 失败/缺运行时的状态直接摆到桌面上，用户不用去翻日志
      try {
        if (state.phase === 'runtime-unavailable' || state.phase === 'failed') {
          pushUi({
            type: 'status',
            text: state.phase === 'runtime-unavailable' ? '运行时还没准备好' : '桌宠没能启动',
            hint: state.lastError || '',
            show: true,
          })
        } else if (state.phase === 'running') {
          pushUi({ type: 'status', show: false })
        }
      } catch { /* ignore */ }
    })
    // 运行时自己推来的气泡/显隐事件（events.txt 的自动演出走这条路）
    // 浏览器显示：把地址写进数据目录并在日志里喊一声，用户点开就能看到角色
    const offBrowser = supervisor.on('browser-url', ({ url, reason }) => {
      logger.info('浏览器显示地址（不需要 Electron）', url, reason ?? '')
      try {
        writeFileSync(join(dirs.data, 'pet-url.txt'), `${url}\n\n把这一行贴进浏览器地址栏就能看到桌宠。\n`)
      } catch (error) {
        logger.warn('写 pet-url.txt 失败', error?.message)
      }
    })
    return () => {
      offUserQuit?.()
      offState?.()
      offBrowser?.()
    }
  }, 'deepfish.state-watch')

  // 后台启动（apply 立即返回，不阻塞 DSH 启动）
  bootstrapPromise = Promise.resolve().then(bootstrap)

  /**
   * 诊断入口：给设置页 / 托盘「诊断」用。
   * @returns {Promise<{ snapshot: any, report: string, summary: string }>} 诊断结果。
   */
  async function diagnose() {
    const snapshotValue = diagnostics.collect({
      supervisor,
      bridge,
      server,
      config: getConfig(),
      dirs,
      pluginRoot: pluginPaths.root,
      toolCount: toolsHandle?.registered.length ?? 0,
      log: logger,
    })
    // 附一份「还缺什么」——诊断就是为了让用户知道下一步做什么
    try {
      const report = await inspectSetup({ config: getConfig(), dirs, pluginRoot: pluginPaths.root, log: logger, env: process.env })
      snapshotValue.setup = {
        ready: report.ready,
        runtimeAvailable: report.runtimeAvailable,
        missing: report.steps.filter((step) => step.status !== 'ok' && !report.skipped.includes(step.id)).map((step) => step.id),
        skipped: report.skipped,
      }
    } catch { /* 诊断不因为这一步失败而失败 */ }
    const report = diagnostics.writeReport(snapshotValue, { dirs, log: logger })
    return { snapshot: snapshotValue, report, summary: diagnostics.summarize(snapshotValue) }
  }

  // 让诊断可被外部脚本调用（tests / 排障）
  try {
    if (typeof globalThis !== 'undefined') {
      globalThis.__deepfish = { diagnose, supervisor, runtime, webRuntime, bridge, server, dirs, log: logger }
    }
  } catch { /* ignore */ }

  logger.info('插件已装配', { namespace: NAMESPACE, defaults: Object.keys(DEFAULTS).length })

  function dispose() {
    if (closed) return
    closed = true
    logger.info('插件卸载')
    if (quitTimer) clearTimeout(quitTimer)
    try {
      bridge.dispose()
    } catch { /* ignore */ }
    try {
      toolsHandle?.dispose()
    } catch { /* ignore */ }
    try {
      webRuntime.dispose()
    } catch { /* ignore */ }
    // keepAliveOnPluginReload=true 时不杀 Electron：新 Host 会通过 control.json + lease 接管
    const keepAlive = getConfig().keepAliveOnPluginReload !== false
    Promise.resolve()
      .then(() => supervisor.dispose({ hard: true }))
      .then(() => (keepAlive ? undefined : supervisor.stop({ reason: 'plugin-unload' })))
      .then(() => server.close())
      .catch((error) => logger.warn('卸载清理失败', error?.message))
  }
  ctx.effect(() => dispose, 'DeepFish runtime lifecycle')
  return dispose
}

/** 便于测试/诊断：插件数据目录。 */
export function dataDirFor(rawConfig) {
  return directories(snapshot(rawConfig)).data
}

/** 便于测试：默认值。 */
export { DEFAULTS }
