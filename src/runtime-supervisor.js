import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureElectron, prepareLauncher } from './electron-provisioner.js'
import { writeJsonAtomic } from './atomic.js'
import { detectIntegrity } from './diagnostics.js'

/** 重启退避序列（毫秒）。 */
const BACKOFF = [1000, 2000, 4000, 8000, 16000]
/** 等 Electron 握手的上限。 */
const HANDSHAKE_TIMEOUT_MS = 45000
/**
 * Chromium 在受限令牌下起不来时的退出码（STATUS_BREAKPOINT）。
 * 现象：electron.exe 一启动就退，连 --version 都跑不了，加 --no-sandbox 才行。
 */
const BREAKPOINT_EXIT = 2147483651
/** 同样是「Chromium 起不来」的另一种表现（ACCESS_VIOLATION，加了 --no-sandbox 之后）。 */
const ACCESS_VIOLATION_EXIT = 3221225477

/** 管理桌宠显示层与 Electron 进程生命周期。 */
export class RuntimeSupervisor extends EventEmitter {
  /**
   * @param {{
   *   getConfig: () => any,
   *   getPresentation?: () => 'desktop' | 'embedded',
   *   dirs: any,
   *   pluginRoot: string,
   *   pluginDesktopDir: string,
   *   log: any,
   *   server: any,
   *   integrity?: { level?: string, low?: boolean },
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
    this.server = options.server
    this.integrity = options.integrity ?? null
    /** 用户主动暂停（区别于崩溃/停止）。 */
    this.paused = false
    this.phase = 'stopped'
    this.mode = 'none'
    /** 'electron' | 'browser' | 'embedded' | null */
    this.display = null
    this.browserUrl = null
    this.electron = null
    this.electronInfo = null
    this.restarts = 0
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
      hasFrames: false,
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
   * 启动显示。可重复调用；并发调用共享同一个 Promise。
   * @returns {Promise<{ ok: boolean, reason?: string }>} 结果。
   */
  async start() {
    if (this.disposed) return { ok: false, reason: '已销毁' }
    // 等待当前停止流程完成再启动。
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
    this.mode = 'web'
    try {
      this.setPhase('provisioning', '准备显示层')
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
      else this.#startBrowserDisplay(result.reason)
    }
    return result
  }

  async #startDesktopDisplay(config, displayWanted) {
    if (displayWanted === 'browser') {
      // 纯浏览器：无 Electron、无 exe。用户打开一个本机页面就能看到角色。
      return this.#startBrowserDisplay('配置指定了浏览器显示')
    }
    // 低完整性令牌下 Chromium 必崩（本机实测 0xC0000005）：直接走浏览器，
    // 省掉一次 130 MB 的无用下载。
    if (displayWanted === 'auto' && this.integrity?.low) {
      this.lastError = '当前进程是低完整性令牌（S-1-16-4096），Electron 起不来；已跳过下载'
      return this.#startBrowserDisplay(this.lastError)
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
        return this.#startBrowserDisplay(this.lastError)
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
      if (displayWanted === 'auto') return this.#startBrowserDisplay(started.reason)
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
        // Electron 未完成握手，先关闭窗口再切换到浏览器显示。
        await this.#stopElectron()
        this.log.warn('Electron 握手超时，改浏览器显示', this.lastError)
        return this.#startBrowserDisplay(this.lastError)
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
   * @param {string} reason 为什么走这条路（写进日志与诊断）。
   * @returns {{ ok: boolean, reason?: string }} 结果。
   */
  #startBrowserDisplay(reason) {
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
    if (this.noGpu) args.push('--disable-gpu', '--use-angle=swiftshader', '--enable-unsafe-swiftshader')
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
      mode: this.mode,
      web: true,
      frames: false,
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
    // 走完整停止流程，关闭 lease 并取消待执行的自动重启。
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
        this.log.warn('Electron 仍然崩，改用软件 WebGL 重试')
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
   * 广播更新后的显示配置。
   * @param {any} next 新配置。
   */
  async applyConfig(next) {
    if (this.server) this.server.broadcastConfig(next)
  }

  /**
   * 停止显示。
   * @param {{
   *   reason?: string,
   *   userQuit?: boolean,
   *   keepElectron?: boolean,
   *   electronAlreadyQuitting?: boolean,
   *   electronTimeoutMs?: number,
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
    this.stopLease()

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

    if (!options.keepElectron) this.setPhase('stopped', reason)
    if (this.userQuit) this.emit('user-quit')
  }

  /** 删掉 electron.pid（正常关闭时调用）。 */
  clearElectronPid() {
    try { rmSync(join(this.dirs.data, 'electron.pid'), { force: true }) } catch { /* ignore */ }
  }

  /**
   * 暂停桌宠显示，保留工具、事件桥和配置。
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
   * 从暂停里恢复显示。
   * @returns {Promise<any>} start() 的结果。
   */
  async resume() {
    if (this.disposed) return { ok: false, reason: 'disposed' }
    this.paused = false
    this.log.info('恢复桌宠')
    return this.start()
  }

  /** 关闭 Electron 窗口，用于切换显示方式。 */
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
   * 可通过 UI 事件请求 Electron 正常关闭，等待超时后结束进程树。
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
        // Chromium 可能有子进程；Windows 下结束整个进程树。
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
    // 默认让 Electron 等待插件热重载接管（Host Lease 兜底）。
    // 但插件被禁用时进程必须真的退干净（验收 #5），所以给一个硬停模式。
    if (options.hard) {
      try {
        await this.#stopElectron()
      } catch (error) {
        this.log?.warn?.('硬停 Electron 失败', error?.message ?? String(error))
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
}
