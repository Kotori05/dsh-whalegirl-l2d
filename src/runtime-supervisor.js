/**
 * 运行时监督者：一个进程树，两种帧来源，一套生命周期。
 *
 * 进程树（任务书 §2.2）：
 *   DSH Host (本插件)
 *     ├─ Electron 主进程（桌面窗口、托盘、鼠标穿透、DPI）
 *     ├─ DeepFish 运行时（headless 版 .NET，业务/工具/事件接收）
 *     └─ l2d-render.exe（由运行时或 Host 之一拥有，见下）
 *
 * 帧来源两种：
 *   - `pipe`：headless 运行时自己管渲染器，把 L2DF 帧写进本插件创建的
 *     Named Pipe。**生产路径**，帧的所有权在业务运行时手里。
 *   - `renderer`：Host 直接拉起 l2d-render.exe 并解析 stdout。**原型路径**：
 *     在没有 .NET 10 SDK、也没有打过补丁的运行时的机器上照样能验证
 *     「插件 → Electron 透明窗口 → 真实 Live2D 帧」这条链路。
 *
 * 状态机：stopped → provisioning → starting → running ⇄ degraded → failed / stopped
 * 崩溃恢复：非零退出按 1s/2s/4s/8s/16s 退避重启，最多 5 次；零退出视为用户主动
 * 退出，不再复活。所有定时器都在 dispose() 里清掉。
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { ensureElectron, prepareLauncher } from './electron-provisioner.js'
import { FrameParser } from './l2df.js'
import { RendererClient } from './renderer-client.js'
import { runtimeLayout } from './paths.js'
import { writeJsonAtomic } from './atomic.js'
import { detectIntegrity } from './diagnostics.js'
import { visualCommands } from './visual.js'

/** 重启退避序列（毫秒）。 */
const BACKOFF = [1000, 2000, 4000, 8000, 16000]
/** 等 Electron 握手的上限。 */
const HANDSHAKE_TIMEOUT_MS = 45000
/** 等运行时 /runtime/capabilities 的上限。 */
const CAPABILITY_TIMEOUT_MS = 20000
/**
 * Chromium 在受限令牌下起不来时的退出码（STATUS_BREAKPOINT）。
 * 现象：electron.exe 一启动就退，连 --version 都跑不了，加 --no-sandbox 才行。
 */
const BREAKPOINT_EXIT = 2147483651
/** 同样是「Chromium 起不来」的另一种表现（ACCESS_VIOLATION，加了 --no-sandbox 之后）。 */
const ACCESS_VIOLATION_EXIT = 3221225477

/**
 * 选运行时：**没有 exe 也能用**。
 *
 * 优先级：full（headless 运行时，能力最全）→ web（纯 JS，工具/事件/记忆都能用，
 * 只是没有 Live2D 骨骼）→ renderer（只有 l2d-render.exe：有画面但没有工具）。
 * 用户可用 `runtimeMode` 强制。
 *
 * 抽成纯函数是为了能测：不碰文件系统、不启动进程。
 * @param {any} config 配置。
 * @param {{ headless?: string | null, renderer?: string | null, model?: string | null, rendererPath?: string }} layout 已探测到的路径。
 * @returns {{ mode: 'full' | 'web' | 'renderer' | 'none', app?: string | null, reason: string }} 选择结果。
 */
export function selectRuntimeMode(config, layout) {
  const headless = layout.headless && existsSync(layout.headless) ? layout.headless : null
  const rendererExists = !!(layout.renderer && existsSync(layout.renderer))
  const model = layout.model && existsSync(layout.model) ? layout.model : null
  const wanted = config.runtimeMode ?? 'auto'

  if (wanted === 'web' && !rendererExists) return { mode: 'web', reason: '配置指定了 web 运行时' }
  if (headless) return { mode: 'full', app: headless, reason: 'headless 运行时' }
  if (wanted === 'native') {
    return { mode: 'none', reason: `runtimeMode=native，但没有 headless 运行时（${layout.headless ?? '(未配置)'}）` }
  }
  // 有渲染器 + 模型：画面用 Live2D（渲染器吐帧），工具/事件仍走内置 JS 运行时——
  // 这样不需要 .NET 运行时，也不用退到矢量角色。
  if (rendererExists && model && (wanted === 'auto' || wanted === 'web')) {
    return { mode: 'web', frames: true, renderer: layout.renderer, reason: '有渲染器：画面走 Live2D 帧，工具走内置 JS 运行时' }
  }
  if (wanted === 'renderer') {
    if (rendererExists && model) return { mode: 'renderer', frames: true, renderer: layout.renderer, reason: '只有 l2d-render.exe：有画面，没有工具' }
    return {
      mode: 'none',
      reason: rendererExists
        ? `找不到模型（${layout.modelPathHint ?? 'model/ 下的 大肥鱼.model3.json'}）`
        : `找不到渲染器：${layout.renderer ?? '(未配置)'}`,
    }
  }
  // 什么都没有：内置 JS 运行时 + 矢量角色
  return { mode: 'web', reason: '没有原生运行时，使用内置 JS 运行时（不需要 exe）' }
}

/**
 * 把「选哪个运行时」的结果整理成 supervisor 用的形状。
 *
 * 抽成纯函数是因为这里**踩过一次坑**：#provisionRuntime 重建对象时把 rames
 * 丢了，于是明明选中了「渲染器帧」却退成矢量角色。现在由这个函数统一带出来。
 * @param {any} config 配置。
 * @param {any} layout 运行时布局。
 * @returns {{ mode: string, frames: boolean, renderer: string | null, app: string | null, reason: string }} 结果。
 */
export function buildRuntimeSelection(config, layout) {
  const selected = selectRuntimeMode(config, layout)
  return {
    mode: selected.mode,
    frames: selected.frames === true,
    renderer: selected.renderer ?? layout.renderer ?? null,
    app: selected.app ?? layout.headless ?? null,
    reason: selected.reason,
  }
}

export class RuntimeSupervisor extends EventEmitter {
  /**
   * @param {{
   *   getConfig: () => any,
   *   dirs: any,
   *   pluginRoot: string,
   *   pluginDesktopDir: string,
   *   log: any,
   *   frameHub: any,
   *   server: any,
   *   backend: any,
   * }} options 依赖。
   */
  constructor(options) {
    super()
    this.getConfig = options.getConfig
    this.getPresentation = options.getPresentation
    this.dirs = options.dirs
    this.pluginRoot = options.pluginRoot
    this.pluginDesktopDir = options.pluginDesktopDir
    this.log = options.log
    this.frameHub = options.frameHub
    this.server = options.server
    this.backend = options.backend
    /** 进程完整性探测结果；低完整性下 Electron 必崩，就别浪费 130 MB 下载了 */
    this.integrity = options.integrity ?? null
    /** 用户主动暂停（区别于崩溃/停止）。 */
    this.paused = false
    /** 渲染器工厂（测试注入；默认真的起 l2d-render.exe） */
    this.createRenderer = options.createRenderer ?? ((opts) => new RendererClient(opts))
    /** 取当前视觉状态（体型/服装）；由 index.js 接到内置 JS 运行时。 */
    this.getVisualState = options.getVisualState ?? (() => null)

    this.phase = 'stopped'
    this.mode = 'none'
    /** 'electron' | 'browser' | 'embedded' | null */
    this.display = null
    this.browserUrl = null
    /** 画面是否来自 l2d-render.exe 的 L2DF 帧 */
    this.frames = false
    this.electron = null
    this.electronInfo = null
    this.runtimeProcess = null
    this.renderer = null
    /** @type {Map<string, import('node:net').Server>} */
    this.streams = new Map()
    this.framesStream = null
    this.eventsStream = null
    this.restarts = 0
    this.runtimeRestarts = 0
    this.lastError = null
    this.userQuit = false
    this.nonce = this.server?.nonce ?? randomBytes(16).toString('hex')
    this.leaseTimer = null
    this.handshakeTimer = null
    this.progress = { phase: 'idle', percent: undefined, detail: '' }
    this.electronReady = false
    this.runningSince = 0
    this.disposed = false
    this.startPromise = null
    /** stop() 幂等锁：并发退出请求共享同一个清理过程。 */
    this.stopPromise = null
    /** 仅用于标记由 Host 主动关闭的 Electron，避免把它误判为用户退出。 */
    this.expectedElectronExits = new WeakSet()
    /** 崩溃重启计时器；stop/dispose 时统一清理。 */
    this.restartTimers = new Set()
    this.runtimeCapabilities = null
    this.leaseFile = this.dirs.lease
    // 受限令牌环境下的降级开关：只在真的崩了以后才打开，并记进诊断
    this.noSandbox = process.env.DEEP_PET_NO_SANDBOX === '1'
    this.noGpu = process.env.DEEP_PET_NO_GPU === '1'
    this.degradations = []
    this.spawnedAt = 0
  }

  /** 当前状态快照（给诊断页、控制接口用）。 */
  get state() {
    const config = this.getConfig()
    return {
      phase: this.phase,
      mode: this.mode,
      display: this.display,
      /** true = 页面该去 /frames 拉 L2DF 帧（而不是画矢量角色） */
      hasFrames: this.frames === true,
      paused: this.paused === true,
      browserUrl: this.browserUrl,
      progress: this.progress,
      electron: {
        running: !!this.electron,
        pid: this.electron?.pid ?? null,
        ready: this.electronReady,
        restarts: this.restarts,
        source: this.electronInfo?.source ?? null,
        version: this.electronInfo?.version ?? null,
        kind: this.electronInfo?.kind ?? null,
        dir: this.electronInfo?.dir ?? null,
      },
      runtime: {
        running: !!this.runtimeProcess,
        pid: this.runtimeProcess?.pid ?? null,
        restarts: this.runtimeRestarts,
        capabilities: this.runtimeCapabilities,
      },
      renderer: this.renderer ? this.renderer.stats() : { running: false },
      frames: this.frameHub.stats(),
      streams: {
        frames: this.framesStream?.safeUrl ?? null,
        events: this.eventsStream?.safeUrl ?? null,
      },
      runningSince: this.runningSince || null,
      lastError: this.lastError,
      userQuit: this.userQuit,
      degradations: this.degradations.slice(),
      /** web = 纯 JS 运行时（不依赖 exe） */
      web: this.mode === 'web',
      config: {
        fps: config.fps,
        scale: config.scale,
        shape: config.shape,
        startHidden: config.startHidden,
      },
    }
  }

  /** 改状态并广播。 */
  setPhase(phase, detail) {
    if (this.phase === phase) return
    this.phase = phase
    this.log.info('运行时状态', phase, detail ?? '')
    this.emit('state', this.state)
  }

  /** 登记一个可统一取消的崩溃重启计时器。 */
  #scheduleRestart(callback, delay) {
    const timer = setTimeout(() => {
      this.restartTimers.delete(timer)
      if (this.disposed || this.userQuit || this.phase === 'stopping' || this.phase === 'stopped') return
      try {
        callback()
      } catch (error) {
        this.log.error('执行重启回调失败', error?.message ?? String(error))
      }
    }, delay)
    timer.unref?.()
    this.restartTimers.add(timer)
    return timer
  }

  /** 清除所有待执行的自动重启。 */
  #clearRestartTimers() {
    for (const timer of this.restartTimers) clearTimeout(timer)
    this.restartTimers.clear()
  }

  /**
   * 记下进程完整性探测结果。低完整性下 Chromium 必崩，跳过 Electron 下载直接走浏览器。
   * @param {{ level?: string, low?: boolean } | null} info 探测结果。
   */
  setIntegrity(info) {
    this.integrity = info ?? null
    if (info?.low) this.log.debug('完整性：低，Electron 会被跳过', info)
  }

  /**
   * 启动整棵进程树。可重复调用；并发调用共享同一个 Promise。
   * @returns {Promise<{ ok: boolean, reason?: string }>} 结果。
   */
  async start() {
    if (this.disposed) return { ok: false, reason: '已销毁' }
    // 停止尚未完成时不允许新进程树与旧进程树交叠。
    if (this.stopPromise) {
      try { await this.stopPromise } catch { /* stop 内部已记录错误 */ }
    }
    if (this.disposed) return { ok: false, reason: '已销毁' }
    if (this.startPromise) return this.startPromise
    this.startPromise = this.#startInner().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  async #startInner() {
    const config = this.getConfig()
    this.userQuit = false
    this.lastError = null
    const displayWanted = config.displayMode ?? 'auto'
    try {
      this.setPhase('provisioning', '解析输入运行时')
      const runtime = this.#provisionRuntime(config)

      // 先开通道（TCP 回环），再起运行时，保证它一连上就能发。
      if (runtime.mode === 'full') {
        const framesStream = await this.openStream('frames')
        if (this.disposed || this.phase === 'stopping' || this.phase === 'stopped') {
          framesStream.close()
          return { ok: false, reason: '启动已取消' }
        }
        this.framesStream = framesStream
        const eventsStream = await this.openStream('events')
        if (this.disposed || this.phase === 'stopping' || this.phase === 'stopped') {
          eventsStream.close()
          return { ok: false, reason: '启动已取消' }
        }
        this.eventsStream = eventsStream
        this.#startBackendRuntime(config, runtime)
      } else if (runtime.frames) {
        // 有渲染器：画面走 L2DF 帧（工具仍由内置 JS 运行时提供）
        this.#startRenderer(config, runtime)
      }
      this.mode = runtime.mode
      this.frames = runtime.frames === true

      // —— 显示层 ——
      if (this.getPresentation?.() === 'embedded') return this.#startEmbeddedDisplay()
      return await this.#startDesktopDisplay(config, displayWanted)
    } catch (error) {
      if (this.disposed || this.phase === 'stopping' || this.phase === 'stopped') {
        return { ok: false, reason: '启动已取消' }
      }
      this.lastError = error?.message ?? String(error)
      this.log.error('启动运行时失败', this.lastError)
      this.setPhase('failed', this.lastError)
      return { ok: false, reason: this.lastError }
    }
  }

  #startEmbeddedDisplay() {
    this.display = 'embedded'
    this.electronReady = false
    this.runningSince = Date.now()
    this.setPhase('running', `mode=${this.mode} display=embedded`)
    return { ok: true, display: 'embedded' }
  }

  async switchPresentation(mode) {
    if (this.startPromise) await this.startPromise
    if (this.stopPromise) await this.stopPromise
    if (this.phase !== 'running') return this.paused ? this.resume() : this.start()
    if (mode === 'embedded') {
      await this.#stopElectron()
      this.server.resetUiEvents()
      return this.#startEmbeddedDisplay()
    }
    const config = this.getConfig()
    const previousDisplay = this.display
    const result = await this.#startDesktopDisplay({ ...config, showOnAgentStart: true, startHidden: false }, 'electron')
    if (!result.ok && !this.disposed && this.phase !== 'stopping' && this.phase !== 'stopped') {
      await this.#stopElectron()
      this.server.resetUiEvents()
      if (previousDisplay === 'embedded') this.#startEmbeddedDisplay()
      else this.#startBrowserDisplay(config, result.reason)
    }
    return result
  }

  async #startDesktopDisplay(config, displayWanted) {
    if (displayWanted === 'browser') {
      // 纯浏览器：无 Electron、无 exe。用户打开一个本机页面就能看到角色。
      return this.#startBrowserDisplay(config, '配置指定了浏览器显示')
    }
    // 低完整性令牌下 Chromium 必崩（本机实测 0xC0000005）：直接走浏览器，
    // 省掉一次 130 MB 的无用下载。
    if (displayWanted === 'auto' && this.integrity?.low) {
      this.lastError = '当前进程是低完整性令牌（S-1-16-4096），Electron 起不来；已跳过下载'
      return this.#startBrowserDisplay(config, this.lastError)
    }

    this.setPhase('provisioning', '解析 Electron 运行时')
    const electron = await this.#provisionElectron(config)
    if (this.disposed || this.phase === 'stopping' || this.phase === 'stopped') {
      return { ok: false, reason: '启动已取消' }
    }
    if (!electron.ok) {
      this.lastError = electron.reason ?? '没有可用的 Electron 运行时'
      if (displayWanted === 'auto') {
        // 自动兜底：Electron 起不来说明环境受限，浏览器页面照样能看
        return this.#startBrowserDisplay(config, this.lastError)
      }
      this.setPhase('runtime-unavailable', this.lastError)
      this.progress = { phase: 'blocked', detail: this.lastError }
      return { ok: false, reason: this.lastError }
    }
    this.electronInfo = electron

    this.setPhase('starting', '拉起 Electron')
    const started = await this.#spawnElectron(config, electron)
    if (this.disposed || this.phase === 'stopping' || this.phase === 'stopped') {
      return { ok: false, reason: '启动已取消' }
    }
    if (!started.ok) {
      this.lastError = started.reason
      if (displayWanted === 'auto') return this.#startBrowserDisplay(config, started.reason)
      this.setPhase('failed', started.reason)
      return { ok: false, reason: started.reason }
    }

    this.#startLease()
    this.setPhase('starting', '等待 Electron 握手')
    const ready = await this.#waitForHandshake(config)
    if (this.disposed || this.phase === 'stopping' || this.phase === 'stopped') {
      return { ok: false, reason: '启动已取消' }
    }
    if (!ready) {
      this.lastError = 'Electron 没有在超时内完成握手'
      if (displayWanted === 'auto') {
        // 有窗口但没握手：只关 Electron，别停渲染器——浏览器显示也要用它的帧
        await this.#stopElectron()
        this.log.warn('Electron 握手超时，改浏览器显示', this.lastError)
        return this.#startBrowserDisplay(config, this.lastError)
      }
      this.setPhase('failed', this.lastError)
      return { ok: false, reason: this.lastError }
    }
    this.electronReady = true
    this.display = 'electron'
    this.runningSince = Date.now()
    this.setPhase('running', `mode=${this.mode} display=electron`)
    return { ok: true }
  }

  /**
   * 浏览器显示：不启动任何 exe，用户用浏览器打开本机页面就是那只桌宠。
   *
   * 这是「不依赖 exe」的最后一块拼图——Electron 起不来的机器（低完整性、
   * 没网络、企业策略）也能看到角色、说话、记事。
   * @param {any} config 配置。
   * @param {string} reason 为什么走这条路（写进日志与诊断）。
   * @returns {{ ok: boolean, reason?: string }} 结果。
   */
  #startBrowserDisplay(config, reason) {
    this.display = 'browser'
    this.browserUrl = this.server?.browserUrl ?? null
    this.electronReady = false
    this.runningSince = Date.now()
    this.log.warn('使用浏览器显示（不需要 Electron）', reason)
    if (this.browserUrl) {
      this.log.info('桌宠页面（用浏览器打开）', this.browserUrl)
      this.emit('browser-url', { url: this.browserUrl, reason })
    }
    this.#startLease()
    this.setPhase('running', `mode=${this.mode} display=browser`)
    return { ok: true, display: 'browser', url: this.browserUrl }
  }

  /**
   * 解析 Electron（含首次下载）。绝不抛错。
   * @param {any} config 配置。
   * @returns {Promise<any>} 解析结果。
   */
  async #provisionElectron(config) {
    try {
      const result = await ensureElectron({
        config,
        dirs: this.dirs,
        pluginRoot: this.pluginRoot,
        log: this.log,
        onProgress: (value) => {
          this.progress = value
          this.emit('progress', value)
        },
      })
      if (!result.ok) return result
      if (result.kind === 'packaged') {
        const launcher = prepareLauncher({
          runtimeDir: result.dir,
          electronRoot: this.dirs.electron,
          pluginDesktopDir: this.pluginDesktopDir,
          log: this.log,
        })
        if (!launcher.ok) return { ok: false, reason: launcher.reason }
        return { ...result, exe: launcher.exe, dir: launcher.dir, kind: 'launcher' }
      }
      return result
    } catch (error) {
      return { ok: false, reason: `解析 Electron 出错：${error?.message ?? error}` }
    }
  }

  /**
   * 决定走哪条运行时路径。
   *
   * 目标：**没有 exe 也能用**。所以优先级是
   *   full（有 headless 运行时，能力最全）
   *   → web（纯 JS，工具/事件/记忆都能用，只是没有 Live2D 骨骼）
   *   → renderer（只有 l2d-render.exe：有画面但没有工具，明确标出来）
   * 用户可以用 `runtimeMode` 强制指定。
   * @param {any} config 配置。
   * @returns {{ mode: 'full' | 'web' | 'renderer' | 'none', layout: any, root: string, reason?: string }} 结果。
   */
  #provisionRuntime(config) {
    const root = this.dirs.deepfish
    const layout = runtimeLayout(root, config.modelPath)
    const selected = buildRuntimeSelection(config, { ...layout, modelPathHint: join(root, 'model') })
    if (selected.mode === 'web') {
      if (selected.frames) this.log.info('画面走渲染器帧，工具走内置 JS 运行时', selected.reason)
      else this.log.warn('没有可用的原生运行时，使用内置 JS 运行时（不需要 exe）', selected.reason)
    }
    if (selected.mode === 'renderer') this.log.warn('只有渲染器：有画面但没有工具与事件', selected.reason)
    return {
      ...selected,
      root,
      layout: { ...layout, app: selected.app },
    }
  }

  /**
   * 起一条本机回环 TCP 通道，等运行时连上来。
   *
   * 为什么不用命名管道：任务书 §7.1 允许「随机端口 + 随机凭据」，而命名管道在
   * 受限/沙箱环境里会被策略挡住（实测 connect 挂住重试）。TCP 回环 + 随机 token
   * 一样只在本机、一样不可被网页利用，且跨环境更稳。
   * @param {'frames' | 'events'} kind 通道类型。
   * @returns {Promise<{ url: string, token: string, port: number, close: Function }>} 通道信息。
   */
  async openStream(kind) {
    const token = randomBytes(16).toString('hex')
    const sockets = new Set()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', (error) => this.log.warn(`${kind} 通道出错`, error.message))
      this.log.info(`运行时已连上${kind === 'frames' ? '帧' : '事件'}通道`)
      let buffer = Buffer.alloc(0)
      let authed = false
      const parser = kind === 'frames' ? new FrameParser() : null
      let eventsRaw = ''

      /** 认证后的数据。 */
      const handlePayload = (payload) => {
        if (kind === 'frames') {
          let frames
          try {
            frames = parser.push(payload)
          } catch (error) {
            this.log.error('帧通道解析失败', error.message)
            socket.destroy()
            return
          }
          for (const frame of frames) this.frameHub.publish(frame)
          return
        }
        eventsRaw += payload.toString('utf8')
        let index
        while ((index = eventsRaw.indexOf('\n')) >= 0) {
          const line = eventsRaw.slice(0, index).trim()
          eventsRaw = eventsRaw.slice(index + 1)
          if (!line) continue
          try {
            this.handleRuntimeEvent(JSON.parse(line))
          } catch (error) {
            this.log.debug('运行时事件解析失败', error.message)
          }
        }
      }

      socket.on('data', (chunk) => {
        if (!authed) {
          buffer = Buffer.concat([buffer, chunk])
          const newline = buffer.indexOf(0x0a)
          if (newline < 0) {
            if (buffer.length > 4096) socket.destroy()
            return
          }
          const line = buffer.subarray(0, newline).toString('utf8')
          const rest = buffer.subarray(newline + 1)
          let given = ''
          try {
            given = JSON.parse(line)?.token ?? ''
          } catch { /* 格式不对就当没认证 */ }
          if (given !== token) {
            this.log.warn(`${kind} 通道 token 不对，断开`)
            socket.destroy()
            return
          }
          authed = true
          if (rest.length) handlePayload(rest)
          return
        }
        handlePayload(chunk)
      })
    })
    server.on('error', (error) => this.log.error(`${kind} 通道监听失败`, error.message))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const port = server.address().port
    this.streams.set(kind, server)
    return {
      token,
      port,
      url: `tcp://${token}@127.0.0.1:${port}`,
      /** 诊断里只给不带 token 的地址。 */
      safeUrl: `tcp://127.0.0.1:${port}`,
      close: () => {
        for (const socket of sockets) {
          try {
            socket.destroy()
          } catch { /* ignore */ }
        }
        try {
          server.close()
        } catch { /* ignore */ }
        this.streams.delete(kind)
      },
    }
  }

  /**
   * 运行时发来的 JSON 事件（气泡、显隐、就绪…）。
   * @param {any} event 事件。
   */
  handleRuntimeEvent(event) {
    if (!event || typeof event.type !== 'string') return
    this.emit('runtime-event', event)
    if (event.type === 'bubble' && typeof event.text === 'string') {
      this.emit('ui-event', { type: 'bubble', text: event.text })
      return
    }
    if (event.type === 'visible') {
      this.emit('ui-event', { type: 'visible', value: event.value !== false })
      return
    }
    if (event.type === 'ready' || event.type === 'configured') {
      this.log.info('运行时通道就绪', event.type)
      this.emit('runtime-ready', event)
    }
  }

  /**
   * 起 headless 运行时。
   * @param {any} config 配置。
   * @param {{ root: string, layout: any }} runtime 运行时信息。
   */
  #startBackendRuntime(config, runtime) {
    const exe = runtime.layout.app
    if (!existsSync(exe)) {
      this.log.error('找不到运行时', exe)
      return
    }
    const args = []
    if (runtime.layout.model) args.push('--model', runtime.layout.model)
    args.push('--headless')
    if (this.framesStream) args.push('--frames', this.framesStream.url)
    if (this.eventsStream) args.push('--events', this.eventsStream.url)
    if (this.leaseFile) args.push('--lease', this.leaseFile)
    args.push('--lease-timeout', String(Math.max(15000, config.hostLeaseTimeoutMs + 15000)))
    args.push('--fps', String(config.fps))
    const child = spawn(exe, args, {
      cwd: runtime.root,
      windowsHide: true,
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DEEP_PET_HOST_PID: String(process.pid) },
    })
    this.#wireRuntime(child, exe)
  }

  /**
   * 绑定运行时进程事件。
   * @param {import('node:child_process').ChildProcess} child 进程。
   * @param {string} exe 可执行文件。
   */
  #wireRuntime(child, exe) {
    this.runtimeProcess = child
    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (text) this.log.debug('runtime stdout', text.slice(0, 400))
    })
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (text) this.log.warn('runtime stderr', text.slice(0, 400))
    })
    child.on('error', (error) => {
      this.log.error('运行时进程出错', error.message)
      this.lastError = `运行时进程出错：${error.message}`
    })
    child.on('exit', (code, signal) => {
      this.runtimeProcess = null
      this.log.info('运行时退出', { code, signal })
      if (this.userQuit || this.phase === 'stopping' || this.phase === 'stopped' || this.disposed) return
      if (code === 0) return
      const config = this.getConfig()
      if (!config.restartOnCrash || this.runtimeRestarts >= BACKOFF.length) {
        this.lastError = `运行时异常退出（code=${code}），不再重启`
        this.setPhase('failed', this.lastError)
        return
      }
      const delay = BACKOFF[this.runtimeRestarts++]
      this.log.warn('运行时异常退出，准备重启', { code, delay })
      this.#scheduleRestart(() => {
        this.#startBackendRuntime(config, { root: this.dirs.deepfish, layout: runtimeLayout(this.dirs.deepfish) })
      }, delay)
    })
    this.log.info('运行时已启动', { exe, pid: child.pid })
  }

  /**
   * Host 直接驱动渲染器（原型路径）。
   * @param {any} config 配置。
   * @param {{ layout: any }} runtime 运行时信息。
   */
  #startRenderer(config, runtime) {
    const size = this.windowPixels ?? this.#windowSize(config)
    // 可注入：测试里不想真起子进程（沙箱里 spawn 会 EPERM，而且还慢）
    this.renderer = this.createRenderer({
      log: this.log,
      cacheDir: join(this.dirs.deepfish, 'cache'),
    })
    this.renderer.on('frame', (frame) => this.frameHub.publish(frame))
    // 关键：启动瞬间发的 exp 命令，渲染器还在加载模型（十几秒），会被丢掉。
    // 等第一帧出来（=模型真的就绪）再把体型/服装补发一次。
    this.renderer.on('first-frame', () => this.applyVisual())
    this.renderer.on('fault', (message) => {
      this.lastError = message
      this.log.error('渲染器故障', message)
      this.emit('state', this.state)
    })
    this.renderer.on('exit', ({ code, stopping }) => {
      this.renderer = null
      if (stopping || this.userQuit || this.phase === 'stopping' || this.phase === 'stopped' || this.disposed) return
      this.log.warn('渲染器退出', { code })
      const fresh = this.getConfig()
      if (!fresh.restartOnCrash) return
      this.#scheduleRestart(() => {
        this.#startRenderer(fresh, { layout: runtimeLayout(this.dirs.deepfish) })
      }, 1500)
    })
    const started = this.renderer.start({
      exe: runtime.layout.renderer,
      model: runtime.layout.model,
      width: size.width,
      height: size.height,
      // 帧是全尺寸 BGRA：630×900×4 ≈ 2.2 MB/帧，60 fps 就是 130 MB/s 的分配压力。
      // 桌宠 30 fps 足够，直接减半（曾经 60 fps 跑一小时把宿主堆推到 OOM）。
      fps: Math.min(Number(config.fps) || 24, 24),
      texScale: Number(config.texScale) || 1,
    })
    if (!started.ok) {
      this.lastError = started.reason
      this.renderer = null
      this.log.error('渲染器起不来', started.reason)
    } else {
      // 启动即恢复已保存的体型/服装（原版 Player.cs 的 settle 流程）
      this.applyVisual()
    }
  }

  /**
   * 按体型和缩放算渲染尺寸。
   * @param {any} config 配置。
   * @returns {{ width: number, height: number }} 像素尺寸。
   */
  #windowSize(config) {
    const base = config.shape === 'full' ? { width: 620, height: 900 } : config.shape === 'chibi' ? { width: 480, height: 640 } : { width: 420, height: 600 }
    const scale = Math.min(2, Math.max(0.5, Number(config.scale) || 1))
    return {
      width: Math.round((base.width * scale) / 2) * 2,
      height: Math.round((base.height * scale) / 2) * 2,
    }
  }

  /**
   * 拉起 Electron 主进程。
   * @param {any} config 配置。
   * @param {any} electron 解析结果。
   * @returns {Promise<{ ok: boolean, reason?: string }>} 结果。
   */
  async #spawnElectron(config, electron) {
    if (this.electron) return { ok: true }
    // 上次崩溃可能留下半死的 Electron（占着单实例锁，新窗口会 1 秒内自退）
    this.#killStaleElectron()
    const desktopDir = this.pluginDesktopDir
    const args = []
    // Chromium 自己的沙箱需要正常令牌；在被降权/受限的环境里会以 STATUS_BREAKPOINT
    // 直接崩（连 --version 都跑不了）。只有观察过这次崩溃才会打开降级开关。
    if (this.noSandbox) args.push('--no-sandbox')
    if (this.noGpu) args.push('--disable-gpu')
    if (electron.kind !== 'launcher') args.push(desktopDir)
    const env = { ...process.env }
    // dsh-island 的经验：不清理这两个变量，Electron 会被当成 node 跑。
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_FORCE_IS_PACKAGED
    env.DEEP_PET_MAIN = join(desktopDir, 'main.js')
    env.DEEP_PET_PRELOAD = join(desktopDir, 'preload.js')
    env.DEEP_PET_UI_DIR = join(this.pluginRoot, 'ui')
    env.DEEP_PET_CONTROL_URL = this.server.baseUrl
    env.DEEP_PET_CONTROL_TOKEN = this.server.token
    env.DEEP_PET_NONCE = this.nonce
    env.DEEP_PET_HOST_PID = String(process.pid)
    env.DEEP_PET_CONTROL_FILE = this.dirs.control
    // 窗口位置/大小持久化：重启后回到上次的位置
    env.DEEP_PET_WINDOW_STATE = join(this.dirs.data, 'window-state.json')
    env.DEEP_PET_LEASE_TIMEOUT = String(config.hostLeaseTimeoutMs)
    env.DEEP_PET_CONFIG = JSON.stringify({
      /** 页面据此决定：拉 L2DF 帧（native）还是自己画矢量角色（web） */
      mode: this.mode,
      web: this.mode === 'web',
      /** true = 画面来自 l2d-render.exe 的帧（即使运行时是 web） */
      frames: this.frames === true,
      scale: config.scale,
      opacity: config.opacity,
      alwaysOnTop: config.alwaysOnTop,
      clickThrough: config.clickThrough,
      startHidden: config.startHidden,
      showOnAgentStart: config.showOnAgentStart,
      hideOnFullscreen: config.hideOnFullscreen,
      bottomMode: config.bottomMode,
      bubbleScale: config.bubbleScale,
      fps: config.fps,
      size: this.#windowSize(config),
    })
    try {
      const child = spawn(electron.exe, args, {
        windowsHide: true,
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      })
      this.electron = child
      this.electronReady = false
      this.server.helloSeen = false
      this.server.lastState = null
      this.spawnedAt = Date.now()
      try { writeFileSync(join(this.dirs.data, 'electron.pid'), String(child.pid)) } catch { /* 记不住也无妨 */ }
      child.stdout?.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim()
        if (text) this.log.debug('electron', text.slice(0, 500))
      })
      child.stderr?.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim()
        if (text) this.log.warn('electron stderr', text.slice(0, 500))
      })
      child.on('error', (error) => {
        this.log.error('Electron 起不来', error.message)
        this.lastError = error.message
      })
      child.on('exit', (code, signal) => this.#onElectronExit(child, code, signal))
      this.log.info('Electron 已启动', { exe: electron.exe, pid: child.pid, kind: electron.kind })
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: `Electron 起不来：${error.message}` }
    }
  }

  /**
   * Electron 退出：区分 Host 预期关闭、用户退出与崩溃。
   * @param {import('node:child_process').ChildProcess} child 子进程。
   * @param {number | null} code 退出码。
   * @param {string | null} signal 信号。
   */
  #onElectronExit(child, code, signal) {
    const current = this.electron === child
    if (current) {
      this.electron = null
      this.electronReady = false
    }
    const expected = this.expectedElectronExits.has(child)
    if (expected) this.expectedElectronExits.delete(child)
    const lived = this.spawnedAt ? Date.now() - this.spawnedAt : 0
    this.log.info('Electron 退出', { code, signal, userQuit: this.userQuit, expected, lived })

    // Host 正在停止、回退到浏览器，或 Electron 已被明确要求关闭：都不是崩溃。
    if (!current || expected || this.phase === 'stopping' || this.phase === 'stopped' || this.disposed) return
    if (!this.electronReady && this.handshakeTimer && code === 0) {
      this.emit('electron-exit-before-ready')
      return
    }

    // 用户从托盘/窗口主动退出时，Electron 会以 0 退出。
    // 不能只把 phase 改成 stopped：还必须清理 Host 拥有的 renderer/runtime 和 lease。
    if (code === 0) {
      void this.stop({
        reason: 'electron-normal-exit',
        electronAlreadyQuitting: true,
      }).catch((error) => this.log.error('清理 Electron 退出后的运行时失败', error?.message ?? String(error)))
      return
    }

    // 受限令牌下 Chromium 起不来：先试 --no-sandbox，再试 --disable-gpu。
    if ((code === BREAKPOINT_EXIT || code === ACCESS_VIOLATION_EXIT) && lived < 15000) {
      if (!this.noSandbox) {
        this.noSandbox = true
        this.degradations.push('no-sandbox')
        this.log.warn('Electron 以 STATUS_BREAKPOINT 启动失败（受限令牌/Chromium 沙箱），改用 --no-sandbox 重试')
        this.emit('degraded', { reason: 'no-sandbox' })
        this.setPhase('starting', '改用 --no-sandbox 重试')
        this.#scheduleRestart(() => {
          this.start().catch((error) => this.log.error('重试 Electron 失败', error?.message))
        }, 300)
        return
      }
      if (!this.noGpu) {
        this.noGpu = true
        this.degradations.push('no-gpu')
        this.log.warn('Electron 仍然崩，再加 --disable-gpu 重试')
        this.emit('degraded', { reason: 'no-gpu' })
        this.#scheduleRestart(() => {
          this.start().catch((error) => this.log.error('重试 Electron 失败', error?.message))
        }, 300)
        return
      }
      // 两种降级都试过还是崩：最可能是进程令牌本身不允许跑 Chromium。
      const integrity = detectIntegrity()
      if (integrity.low) {
        this.lastError = 'Electron 在低完整性（Low Mandatory Level）进程里起不来。把插件和 DSH 放到普通目录、用普通终端启动 DSH 再试（沙箱工作区里跑不了桌面窗口）。'
      } else {
        this.lastError = `Electron 启动即崩（code=${code}），已试过 --no-sandbox / --disable-gpu`
      }
      this.setPhase('failed', this.lastError)
      return
    }

    const config = this.getConfig()
    if (!config.restartOnCrash || this.restarts >= BACKOFF.length) {
      this.lastError = `Electron 反复崩溃（最后一次 code=${code}），已放弃重启`
      this.setPhase('failed', this.lastError)
      return
    }
    const delay = BACKOFF[this.restarts++]
    this.log.warn('Electron 崩溃，准备重启', { code, delay })
    this.#scheduleRestart(() => {
      this.start().catch((error) => this.log.error('重启 Electron 失败', error?.message))
    }, delay)
  }

  /**
   * 等 Electron 握手（控制接口收到 hello 会调用 markElectronReady）。
   * @param {any} config 配置。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async #waitForHandshake(config) {
    if (this.electronReady) return true
    return new Promise((resolve) => {
      let settled = false
      const finish = (ready) => {
        if (settled) return
        settled = true
        if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
        this.handshakeTimer = null
        this.removeListener('electron-ready', onReady)
        this.removeListener('stopping', onStopping)
        this.removeListener('electron-exit-before-ready', onStopping)
        resolve(ready)
      }
      const onReady = () => finish(true)
      const onStopping = () => finish(false)
      const timer = setTimeout(() => finish(this.electronReady), Math.min(
        HANDSHAKE_TIMEOUT_MS,
        Math.max(5000, config.hostLeaseTimeoutMs),
      ))
      timer.unref?.()
      this.handshakeTimer = timer
      this.once('electron-ready', onReady)
      this.once('stopping', onStopping)
      this.once('electron-exit-before-ready', onStopping)
    })
  }

  /** 控制接口收到 hello 时调用。 */
  markElectronReady(payload) {
    if (this.disposed || this.phase === 'stopping' || this.phase === 'stopped') return false
    if (this.electronInfo?.kind !== 'launcher' && this.electron?.pid !== payload?.pid) return false
    if (!this.electron) return false
    if (this.electronReady) return true
    this.electronReady = true
    this.log.info('Electron 握手完成')
    this.emit('electron-ready')
    this.emit('state', this.state)
    return true
  }

  /** Host Lease：每 5 秒写一次心跳文件。 */
  #startLease() {
    this.stopLease()
    const tick = () => {
      try {
        writeJsonAtomic(this.leaseFile, {
          hostPid: process.pid,
          nonce: this.nonce,
          controlUrl: this.server.baseUrl,
          at: Date.now(),
        })
      } catch (error) {
        this.log.warn('写 lease 失败', error.message)
      }
    }
    tick()
    this.leaseTimer = setInterval(tick, 5000)
    this.leaseTimer.unref?.()
  }

  /** 停掉 lease 心跳。 */
  stopLease() {
    if (this.leaseTimer) {
      clearInterval(this.leaseTimer)
      this.leaseTimer = null
    }
  }

  /**
   * 更新配置：只把需要重建进程的那几项挑出来处理。
   * @param {any} next 新配置。
   * @param {any} previous 旧配置。
   */
  async applyConfig(next, previous) {
    if (this.renderer && next.fps !== previous.fps) this.renderer.send(`fps ${next.fps}`)
    if (this.renderer && !this.windowPixels && (next.scale !== previous.scale || next.shape !== previous.shape)) {
      const size = this.#windowSize(next)
      this.renderer.resize(size.width, size.height)
      this.log.info('渲染器基础尺寸已更新', size)
    }
    if (this.server) this.server.broadcastConfig(next)
  }

  /**
   * 发指令给渲染器（原型路径下由 Host 直接驱动）。
   * @param {string} command 命令。
   * @returns {boolean} 是否发出。
   */
  sendRenderer(command) {
    return this.renderer ? this.renderer.send(command) : false
  }

  /**
   * 停整棵树。
   * @param {{
   *   reason?: string,
   *   userQuit?: boolean,
   *   keepElectron?: boolean,
   *   electronAlreadyQuitting?: boolean,
   *   electronTimeoutMs?: number,
   *   runtimeTimeoutMs?: number,
   * }} [options] 停止选项。
   * @returns {Promise<void>} 结束。
   */
  stop(options = {}) {
    // 用户退出优先级高于普通 Host 清理；重复调用共享同一个 Promise。
    this.userQuit = this.userQuit || options.userQuit === true
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = Promise.resolve()
      .then(() => this.#stopInner(options))
      .finally(() => {
        this.stopPromise = null
      })
    return this.stopPromise
  }

  async #stopInner(options = {}) {
    const reason = options.reason ?? 'host-stop'
    this.log.info('停止运行时', reason)
    this.setPhase('stopping', reason)
    this.emit('stopping', reason)
    this.#clearRestartTimers()
    if (this.resizeTimer) clearTimeout(this.resizeTimer)
    this.resizeTimer = null
    this.stopLease()

    // 先关帧/事件通道，避免停止过程仍有新数据进入 Host。
    this.framesStream?.close()
    this.eventsStream?.close()
    this.framesStream = null
    this.eventsStream = null

    if (this.renderer) {
      try {
        await this.renderer.stop(reason)
      } catch (error) {
        this.log.warn('停止渲染器失败', error?.message ?? String(error))
      } finally {
        this.renderer = null
      }
    }

    const child = this.electron
    if (child && !options.keepElectron) {
      this.expectedElectronExits.add(child)
      try {
        await this.#gracefulKill(child, options.electronTimeoutMs ?? 4000, {
          requestWindowShutdown: options.electronAlreadyQuitting !== true,
          reason,
        })
      } catch (error) {
        this.log.warn('停止 Electron 失败', error?.message ?? String(error))
      } finally {
        if (this.electron === child) this.electron = null
        this.electronReady = false
      }
    }

    const runtime = this.runtimeProcess
    if (runtime) {
      // Headless Runtime 当前没有独立的 Host shutdown HTTP 端点。
      // 先给断开的帧/事件通道一个短暂退出窗口，超时后结束整个进程树。
      try {
        await this.#gracefulKill(runtime, options.runtimeTimeoutMs ?? 1000)
      } catch (error) {
        this.log.warn('停止 DeepFish Runtime 失败', error?.message ?? String(error))
      } finally {
        if (this.runtimeProcess === runtime) this.runtimeProcess = null
      }
    }

    if (!options.keepElectron) this.setPhase('stopped', reason)
    if (this.userQuit) this.emit('user-quit')
  }

  /** 删掉 electron.pid（正常关闭时调用）。 */
  clearElectronPid() {
    try { rmSync(join(this.dirs.data, 'electron.pid'), { force: true }) } catch { /* ignore */ }
  }

  /**
   * 把当前视觉状态（体型/服装）同步给原生渲染器。
   * @param {{ shape?: string, wearing?: string[] }} [state] 视觉状态；省略则现取。
   * @returns {boolean} 是否下发成功。
   */
  applyVisual(state) {
    const renderer = this.renderer
    if (!renderer || typeof renderer.sendAll !== 'function') return false
    const visual = state ?? this.getVisualState?.() ?? null
    if (!visual) return false
    const commands = visualCommands(visual)
    const sent = renderer.sendAll(commands)
    this.log.info('已同步模型外观', { shape: visual.shape ?? 'small', wearing: (visual.wearing ?? []).length, commands: sent })
    return true
  }

  /**
   * 暂停桌宠：关掉 Electron 和渲染器，但保留插件注册状态（工具、事件桥、配置）。
   * 恢复走 resume()，或者任何一次「叫她」的调用。
   * @param {string} [reason] 暂停原因。
   * @returns {Promise<{ ok: boolean, paused: boolean }>} 结果。
   */
  async pause(reason = 'pause') {
    this.paused = true
    try {
      await this.stop({ reason })
    } catch (error) {
      this.log.warn('暂停失败', error?.message ?? String(error))
      return { ok: false, paused: this.paused }
    }
    this.lastError = null
    this.log.info('桌宠已暂停（工具与配置保留）')
    return { ok: true, paused: true }
  }

  /**
   * 从暂停里恢复：重新拉起 Electron/渲染器。
   * @returns {Promise<any>} start() 的结果。
   */
  async resume() {
    if (this.disposed) return { ok: false, reason: 'disposed' }
    this.paused = false
    this.log.info('恢复桌宠')
    return this.start()
  }

  /**
   * 窗口尺寸变化时同步渲染器的输出尺寸（DIP × 显示器缩放 = 物理像素）。
   * @param {{ contentSize?: { width?: number, height?: number }, bounds?: { width?: number, height?: number }, scaleFactor?: number }} state 心跳里的角色视口与窗口状态。
   * @returns {boolean} 是否真的下发了 resize。
   */
  setWindowSize(state) {
    const viewport = state?.contentSize ?? state?.bounds
    const width = Number(viewport?.width)
    const height = Number(viewport?.height)
    const embedded = state?.surface === 'embedded'
    const minimum = (embedded || state?.surface === 'desktop') && state?.contentSize ? 1 : 80
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < minimum || height < minimum) return false
    const scale = Math.max(embedded ? 0.25 : 1, Math.min(embedded ? 16 : 3, Number(state?.scaleFactor) || 1))
    // 按物理像素渲染，避免高 DPI 桌面把 720p 帧放大到 150%/175% 后发糊。
    // 1600px 上限仍限制极端窗口尺寸；24 FPS 下约 1.7MP/帧的内存流量可控。
    const MAX_HEIGHT = 1600
    const pixelScale = Math.min(scale, MAX_HEIGHT / Math.max(width, height))
    const targetX = Math.max(1, Math.round(width * pixelScale))
    const targetY = Math.max(1, Math.round(height * pixelScale))
    if (this.windowPixels && this.windowPixels.width === targetX && this.windowPixels.height === targetY) return false
    this.windowPixels = { width: targetX, height: targetY }
    if (this.resizeTimer) clearTimeout(this.resizeTimer)
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null
      const renderer = this.renderer
      if (!renderer || typeof renderer.resize !== 'function') return
      try {
        renderer.resize(this.windowPixels.width, this.windowPixels.height)
        this.log.info('渲染器尺寸已跟随窗口', { ...this.windowPixels })
      } catch (error) {
        this.log.warn('渲染器 resize 失败', error?.message ?? String(error))
      }
    }, 200)
    this.resizeTimer.unref?.()
    return true
  }

  /** 只关 Electron 窗口，保留渲染器和后端（浏览器显示还要用帧）。 */
  async #stopElectron() {
    const child = this.electron
    this.electron = null
    this.electronReady = false
    if (this.server) {
      this.server.helloSeen = false
      this.server.lastState = null
    }
    this.clearElectronPid?.()
    if (!child) return
    this.expectedElectronExits.add(child)
    try {
      await this.#gracefulKill(child, 3000, {
        requestWindowShutdown: true,
        reason: 'display-fallback',
      })
    } catch (error) {
      this.log.warn('关 Electron 失败', error?.message ?? String(error))
    }
  }

  /** 上次崩溃留下的 Electron 会占着单实例锁，启动前先清掉。 */
  #killStaleElectron() {
    const file = join(this.dirs.data, 'electron.pid')
    try {
      if (!existsSync(file)) return
      const pid = Number(readFileSync(file, 'utf8').trim())
      rmSync(file, { force: true })
      if (!pid) return
      const list = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      if (!/electron\.exe/i.test(list.stdout || '')) return
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 })
      this.log.warn('清理上次残留的 Electron', { pid })
    } catch { /* 清理失败不影响主流程 */ }
  }

  /**
   * 等待进程退出；仅 Electron 可选择通过 UI 事件请求优雅关闭。
   * Runtime 没有当前可用的 Host shutdown 端点，超时后结束整个进程树。
   * @param {import('node:child_process').ChildProcess} child 进程。
   * @param {number} timeoutMs 等待时间。
   * @param {{ requestWindowShutdown?: boolean, reason?: string }} [options] 选项。
   * @returns {Promise<boolean>} 是否在超时前退出。
   */
  async #gracefulKill(child, timeoutMs, options = {}) {
    if (!child) return true
    if (child.exitCode !== null || child.signalCode !== null) return true

    const exited = await new Promise((resolve) => {
      let settled = false
      let timer = null
      const finish = (value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        child.removeListener?.('exit', onExit)
        resolve(value)
      }
      const onExit = () => finish(true)

      // 先挂监听，再发关闭请求，避免进程很快退出时错过 exit 事件。
      child.once('exit', onExit)
      timer = setTimeout(() => finish(false), Math.max(0, timeoutMs))
      timer.unref?.()

      if (options.requestWindowShutdown) {
        try {
          // 这是 Host → Electron 的单向关闭命令；绝不能调用 requestQuit，
          // 后者是 Electron → Host 的用户退出回调，会再次进入 supervisor.stop()。
          if (typeof this.server?.requestShutdown === 'function') {
            this.server.requestShutdown(options.reason ?? 'host-stop')
          } else {
            this.server?.pushUiEvent?.({ type: 'host-shutdown', reason: options.reason ?? 'host-stop' })
          }
        } catch (error) {
          this.log.warn('发送 Electron 关闭请求失败', error?.message ?? String(error))
        }
      }

      // 处理监听器注册与关闭请求之间已经退出的竞态。
      if (child.exitCode !== null || child.signalCode !== null) finish(true)
    })

    if (exited) return true

    this.log.warn('进程没按时退出，强制结束整棵进程树', child.pid)
    try {
      // 先走 Node 自己的 kill（生命周期测试依赖这次调用，语义也最直接）
      child.kill?.('SIGKILL')
      if (process.platform === 'win32' && child.pid) {
        // Chromium/.NET 可能有子进程；Windows 下再结束整个进程树，避免留下孤儿。
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 8000,
        })
      }
    } catch (error) {
      this.log.warn('强制结束进程失败', error?.message ?? String(error))
    }
    return false
  }

  /** 插件卸载 / Host 关闭。 */
  async dispose(options = {}) {
    if (this.disposed) return
    this.disposed = true
    this.#clearRestartTimers()
    this.emit('stopping', 'dispose')
    this.stopLease()
    if (this.renderer) {
      await this.renderer.stop('dispose')
      this.renderer = null
    }
    this.framesStream?.close()
    this.eventsStream?.close()
    this.framesStream = null
    this.eventsStream = null
    // 默认不杀 Electron/运行时：插件热重载要能接管（Host Lease 兜底）。
    // 但插件被禁用时进程必须真的退干净（验收 #5），所以给一个硬停模式。
    if (options.hard) {
      try {
        await this.#stopElectron()
      } catch (error) {
        this.log?.warn?.('硬停 Electron 失败', error?.message ?? String(error))
      }
      try {
        const runtime = this.runtimeProcess
        this.runtimeProcess = null
        if (runtime) await this.#gracefulKill(runtime, 3000)
      } catch (error) {
        this.log?.warn?.('硬停运行时失败', error?.message ?? String(error))
      }
    }
    try {
      rmSync(`${this.leaseFile}.stopping`, { force: true })
    } catch { /* ignore */ }
    this.removeAllListeners()
  }

  /**
   * 读一次 lease 文件（诊断/测试用）。
   * @returns {any} 内容或 null。
   */
  readLease() {
    try {
      return JSON.parse(readFileSync(this.leaseFile, 'utf8'))
    } catch {
      return null
    }
  }

  /**
   * 确保运行时目录存在（迁移/首装时用）。
   * @param {string} root 目录。
   */
  static ensureRuntimeDir(root) {
    mkdirSync(join(root, 'bin'), { recursive: true })
    mkdirSync(join(root, 'cache'), { recursive: true })
  }
}

/**
 * 算能力探测地址（供 backend-client 用）。
 * @param {number} port 端口。
 * @returns {string} URL。
 */
export function capabilityUrl(port) {
  return `http://127.0.0.1:${port}/runtime/capabilities`
}

export { CAPABILITY_TIMEOUT_MS }
