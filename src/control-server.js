/**
 * 本机控制通道（Host ↔ Electron 主进程）。
 *
 * 只监听 127.0.0.1、随机端口、随机 token；**拒绝带非本机 Origin 的请求**
 * （浏览器网页才会带 Origin，别的网页因此控制不了桌宠）。控制 token 只通过
 * 环境变量交给子进程，不写日志、不给页面。
 *
 * 路由：
 *   GET  /health                无认证，只回 nonce 与状态，给 Electron 判活
 *   POST /pet/hello             握手（认证）：确认身份，拿配置和帧票据
 *   POST /pet/state             上报窗口状态/交互状态（认证）
 *   POST /pet/input             上报一次交互（触摸/拖动/悬停）（认证）
 *   POST /pet/log               上报渲染器日志（认证）
 *   POST /pet/quit              请求 Host 主动结束桌宠（认证）
 *   GET  /pet/config            读当前配置（认证，带版本号）
 *   GET  /frames?ticket=…       二进制 L2DF 帧流（票据认证，页面可用）
 *   GET  /pet/ui-events?ticket=… 气泡/显隐/状态事件（票据认证，页面可用）
 *   GET  /ui/…                  桌宠 UI 静态资源（页面本体，随机路径前缀）
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { writeJsonAtomic } from './atomic.js'
import { encodeHeader } from './l2df.js'

/** 请求体上限（任务书 §7.1「限制请求体大小」）。 */
const MAX_BODY = 1024 * 1024
/** 帧票据有效期。 */
const TICKET_TTL_MS = 10 * 60 * 1000
/** 单条帧流允许的最长空闲（之后主动断开，让页面重连）。 */
const FRAME_IDLE_MS = 120 * 1000

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
}

export class ControlServer {
  /**
   * @param {{
   *   log: any,
   *   frameHub: any,
   *   uiDir: string,
   *   controlFile: string,
   *   getConfig: () => any,
   *   onInput?: (input: any) => void,
   *   onLog?: (entry: any) => void,
   *   onState?: (state: any) => void,
   *   onQuitRequest?: (reason: string) => void,
   *   onHello?: (payload: any) => void,
   *   nonce: string,
   * }} options 依赖。
   */
  constructor(options) {
    this.log = options.log
    this.frameHub = options.frameHub
    this.uiDir = options.uiDir
    this.controlFile = options.controlFile
    this.getConfig = options.getConfig
    this.getUiConfig = options.getUiConfig ?? (() => ({}))
    this.onInput = options.onInput ?? (() => {})
    this.onControl = options.onControl ?? (() => true)
    this.getPresentation = options.getPresentation ?? (() => ({ available: false, mode: 'desktop', layer: 'top' }))
    this.setPresentation = options.setPresentation ?? (() => ({ ok: false, reason: '网页显示不可用' }))
    this.onLog = options.onLog ?? (() => {})
    this.onState = options.onState ?? (() => {})
    this.onQuitRequest = options.onQuitRequest ?? (() => {})
    this.onHello = options.onHello ?? (() => {})
    /** 浏览器地址要带上当前运行时模式（web / full / renderer） */
    this.getMode = options.getMode ?? (() => 'web')
    /** 页面是不是该拉 L2DF 帧（有渲染器时） */
    this.getFrames = options.getFrames ?? (() => false)
    /** 模型信息与文件（页面据此加载 Live2D；没有模型就退回矢量角色） */
    this.getModelInfo = options.getModelInfo ?? (() => ({ available: false }))
    this.resolveModelFile = options.resolveModelFile ?? (() => null)
    /** Live2D Core 等随插件分发的静态资源目录 */
    this.vendorDir = options.vendorDir ?? join(options.uiDir ?? '.', 'vendor')
    /** 用户自己放的 Cubism Core 等（不打包进插件） */
    this.webSdkDir = options.webSdkDir ?? join(options.dataDir ?? '.', 'web-sdk')
    this.nonce = options.nonce
    this.token = randomBytes(32).toString('hex')
    this.uiPrefix = '/' + randomBytes(8).toString('hex')
    /**
     * 浏览器显示模式用的长期票据：不随握手过期，方便用户把页面留在浏览器标签里。
     * 仍然是随机值、只存在于本机 control.json 与日志里。
     */
    this.browserTicket = randomBytes(24).toString('hex')
    /** 当前 Electron UI 会话票据：随握手轮换，但不因 10 分钟闲置而过期。 */
    this.uiTicket = null
    this.server = null
    this.port = 0
    this.frameStreams = new Set()
    this.tickets = new Map()
    this.helloSeen = false
    this.lastState = null
    this.configVersion = 1
    /** @type {{ id: number, type: string, [key: string]: any }[]} */
    this.uiEvents = []
    this.uiEventSeq = 0
    this.stats = { requests: 0, rejected: 0, frames: 0, inputs: 0 }
  }

  /**
   * 校验票据：浏览器票据长期有效；当前 Electron 握手票据在本次会话内有效并随新握手轮换；
   * 其他临时票据按 10 分钟过期。
   * @param {string | null} ticket 票据。
   * @returns {boolean} 是否有效。
   */
  #ticketValid(ticket) {
    if (ticket && (ticket === this.browserTicket || ticket === this.uiTicket)) return true
    const record = ticket ? this.tickets.get(ticket) : null
    if (!record) return false
    if (Date.now() - record.at > TICKET_TTL_MS) {
      this.tickets.delete(ticket)
      return false
    }
    return true
  }

  /** 页面可见配置：只返回 UI 需要的状态，不把 Host 配置、记忆正文、Token 或内部路径暴露给页面。 */
  async #uiConfig() {
    try {
      return await this.getUiConfig?.() ?? {}
    } catch (error) {
      this.log.warn('读取桌宠 UI 状态失败', error?.message ?? String(error))
      return {}
    }
  }

  /** Electron Main 握手配置：主进程可获得窗口设置；页面票据不可读取这份完整配置。 */
  async #handshakeConfig() {
    return { ...(this.getConfig?.() ?? {}), ...(await this.#uiConfig()) }
  }

  /**
   * 浏览器显示模式的页面地址（无 exe、无 Electron 也能看角色）。
   * 带上当前运行时模式，页面据此决定是贴 L2DF 帧还是画矢量角色。
   * @returns {string} 带票据的 URL。
   */
  get browserUrl() {
    const mode = this.getMode?.() ?? 'web'
    const frames = this.getFrames?.() ? '&frames=1' : ''
    return `${this.baseUrl}${this.uiPrefix}/index.html?ticket=${this.browserTicket}&browser=1&surface=browser&mode=${encodeURIComponent(mode)}${frames}`
  }

  /** 给未来 DSH Client iframe 使用的同源页面地址；当前版本只提供地址，不注册 Client 面板。 */
  get dshPageUrl() {
    const mode = this.getMode?.() ?? 'web'
    const frames = this.getFrames?.() ? '&frames=1' : ''
    return `${this.baseUrl}${this.uiPrefix}/index.html?ticket=${this.browserTicket}&browser=1&surface=dsh&mode=${encodeURIComponent(mode)}${frames}`
  }

  /**
   * 推一条 UI 事件（气泡、显隐、状态、退出）。
   * @param {{ type: string, [key: string]: any }} event 事件。
   */
  /** 清空 UI 事件队列（重启/恢复时用：避免页面重放旧的 quit/visible 事件）。 */
  resetUiEvents() {
    this.uiEvents = []
    this.uiEventSeq = 0
  }

  pushUiEvent(event) {
    if (!event || typeof event.type !== 'string') return
    this.uiEventSeq += 1
    this.uiEvents.push({ id: this.uiEventSeq, at: Date.now(), ...event })
    if (this.uiEvents.length > 200) this.uiEvents.splice(0, this.uiEvents.length - 200)
  }

  /** 控制通道根地址。 */
  get baseUrl() {
    return `http://127.0.0.1:${this.port}`
  }

  /** 页面地址（含随机前缀）。 */
  get uiUrl() {
    return `${this.baseUrl}${this.uiPrefix}/index.html`
  }

  /**
   * 启动监听。
   * @returns {Promise<void>} 就绪。
   */
  async listen() {
    if (this.server) return
    this.server = createServer((req, res) => {
      this.#handle(req, res).catch((error) => {
        const status = Number(error?.status) || 500
        if (status === 500) this.log.warn('控制通道请求出错', error?.message ?? error)
        try {
          this.#json(res, status, { error: status === 413 ? '请求太大' : 'internal' })
        } catch { /* ignore */ }
      })
    })
    this.server.keepAliveTimeout = 5000
    // 记下所有连接：关闭时要主动断掉长连接（帧流是 keep-alive 的），否则 close 会一直等。
    this.sockets = new Set()
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    await new Promise((resolvePromise, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject)
        this.port = this.server.address().port
        resolvePromise()
      })
    })
    // 上次崩溃/没退干净的实例会留下 control.json；如果 hostPid 已不在，
    // 旧地址会误导 Electron（表现为「握手失败 fetch failed」）。先清掉再写。
    try {
      if (existsSync(this.controlFile)) {
        const stale = JSON.parse(readFileSync(this.controlFile, 'utf8'))
        const pid = Number(stale?.hostPid)
        let alive = false
        if (pid > 0) {
          try { process.kill(pid, 0); alive = true } catch { alive = false }
        }
        if (!alive) {
          rmSync(this.controlFile, { force: true })
          this.log?.info?.('清理了旧实例的 control.json', { pid: pid || null })
        }
      }
    } catch { /* 读不动就交给写入覆盖 */ }
    this.#writeControlFile('running')
    this.log.info('控制通道已监听', this.baseUrl, '（页面前缀已随机化）')
  }

  /**
   * 写 control.json（含 token，权限依赖目录）。
   * @param {'running' | 'stopped'} state 状态。
   */
  #writeControlFile(state) {
    try {
      writeJsonAtomic(this.controlFile, {
        state,
        url: this.baseUrl,
        token: this.token,
        nonce: this.nonce,
        hostPid: process.pid,
        uiPrefix: this.uiPrefix,
        at: Date.now(),
      })
    } catch (error) {
      this.log.warn('写 control.json 失败', error?.message)
    }
  }

  /**
   * 读请求体（限长）。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @returns {Promise<Buffer>} 体。
   */
  async #body(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY) {
        const error = new Error('请求太大')
        error.status = 413
        throw error
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }

  /**
   * 校验 Authorization。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @returns {boolean} 是否通过。
   */
  #authorized(req) {
    const header = req.headers.authorization
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
    const given = Buffer.from(header.slice(7))
    const expected = Buffer.from(this.token)
    if (given.length !== expected.length) return false
    try {
      return timingSafeEqual(given, expected)
    } catch {
      return false
    }
  }

  /**
   * 拒绝浏览器跨源请求：只允许我们自己的页面（host:port 一致）。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @returns {boolean} 是否放行。
   */
  #originAllowed(req) {
    const origin = req.headers.origin
    if (origin === undefined) return true // 非浏览器客户端（Electron 主进程）不带 Origin
    return origin === this.baseUrl
  }

  /** 发 JSON。 */
  #json(res, status, value) {
    const text = JSON.stringify(value ?? null)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
    })
    res.end(text)
  }

  /**
   * 处理一个请求。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @param {import('node:http').ServerResponse} res 响应。
   */
  async #handle(req, res) {
    this.stats.requests += 1
    const url = new URL(req.url ?? '/', this.baseUrl)
    const path = url.pathname
    if (!this.#originAllowed(req)) {
      this.stats.rejected += 1
      this.#json(res, 403, { error: '不接受网页里发来的请求' })
      return
    }

    if (path === '/health') {
      this.#json(res, 200, {
        ok: true,
        nonce: this.nonce,
        hello: this.helloSeen,
        mode: this.lastState?.mode ?? null,
        configVersion: this.configVersion,
      })
      return
    }

    if (path === '/frames') {
      this.#serveFrames(req, res, url)
      return
    }

    if (path === '/pet/ui-events') {
      // 页面专用：用单次票据授权（不把控制 token 交给网页）。
      if (!this.#ticketValid(url.searchParams.get('ticket'))) {
        this.#json(res, 401, { error: '票据无效或已过期' })
        return
      }
      const since = Number(url.searchParams.get('since') ?? '0') || 0
      this.#json(res, 200, { events: this.uiEvents.filter((event) => event.id > since), version: this.configVersion })
      return
    }

    if (path.startsWith(this.uiPrefix + '/')) {
      this.#serveUi(req, res, path.slice(this.uiPrefix.length))
      return
    }

    // —— Live2D 资源（页面用票据取；模型文件在用户目录里，不打包） ——
    if (path === '/pet/model/info') {
      const ticket = url.searchParams.get('ticket')
      if (!this.#authorized(req) && !(ticket && (ticket === this.browserTicket || ticket === this.uiTicket))) {
        this.#json(res, 401, { error: '要带控制 token 或浏览器票据' })
        return
      }
      this.#json(res, 200, this.getModelInfo?.() ?? { available: false })
      return
    }
    if (path.startsWith('/pet/model/')) {
      const ticket = url.searchParams.get('ticket')
      if (!this.#ticketValid(ticket)) {
        this.stats.rejected += 1
        this.#json(res, 401, { error: '票据无效或已过期' })
        return
      }
      this.#serveModelFile(res, path.slice('/pet/model/'.length))
      return
    }
    if (path.startsWith('/pet/vendor/')) {
      const ticket = url.searchParams.get('ticket')
      if (!this.#ticketValid(ticket)) {
        this.stats.rejected += 1
        this.#json(res, 401, { error: '票据无效或已过期' })
        return
      }
      this.#serveVendorFile(res, path.slice('/pet/vendor/'.length))
      return
    }

    // 页面可用的最小票据权限：输入、控制和读取 UI 配置；其他业务接口仍要求 Bearer Token。
    const gateTicket = url.searchParams.get('ticket')
    const ticketedPagePaths = new Set(['/pet/input', '/pet/control', '/pet/config'])
    const ticketAllowed = ticketedPagePaths.has(path) && gateTicket && this.#ticketValid(gateTicket)
    if (!this.#authorized(req) && !ticketAllowed) {
      this.stats.rejected += 1
      this.#json(res, 401, { error: '要带控制通道的 token' })
      return
    }

    if (path === '/pet/hello' && req.method === 'POST') {
      const body = await this.#body(req)
      let payload = {}
      try {
        payload = body.length ? JSON.parse(body.toString('utf8')) : {}
      } catch {
        this.#json(res, 400, { error: 'JSON 写得不对' })
        return
      }
      if (payload.nonce && payload.nonce !== this.nonce) {
        this.stats.rejected += 1
        this.#json(res, 409, { error: 'nonce 不匹配（可能是上一代 Host）', nonce: this.nonce })
        return
      }
      this.helloSeen = true
      if (this.uiTicket) this.tickets.delete(this.uiTicket)
      const ticket = this.#mintTicket(req.socket.remoteAddress)
      this.uiTicket = ticket
      this.log.info('Electron 握手', { pid: payload.pid, version: payload.version })
      // 告诉监督者：窗口真的起来了（spawn 成功 ≠ 握手成功）
      try {
        this.onHello(payload)
      } catch (error) {
        this.log.warn('握手回调失败', error?.message)
      }
      this.#json(res, 200, {
        ok: true,
        nonce: this.nonce,
        config: await this.#handshakeConfig(),
        configVersion: this.configVersion,
        framesUrl: `${this.baseUrl}/frames?ticket=${ticket}`,
        uiUrl: `${this.uiUrl}?ticket=${ticket}`,
        leaseMs: this.getConfig().hostLeaseTimeoutMs,
      })
      return
    }

    if (path === '/pet/state' && req.method === 'POST') {
      const body = await this.#body(req)
      try {
        const payload = JSON.parse(body.toString('utf8'))
        this.lastState = { ...payload, at: Date.now() }
        this.onState(this.lastState)
      } catch { /* 忽略坏包 */ }
      this.#json(res, 200, { ok: true })
      return
    }

    if (path === '/pet/control' && req.method === 'POST') {
      // 页面右下角/右键面板：体型、大小、服装
      const ticket = url.searchParams.get('ticket')
      if (!this.#authorized(req) && !this.#ticketValid(ticket)) {
        this.#json(res, 401, { error: '要带控制 token 或有效页面票据' })
        return
      }
      let payload = {}
      try { payload = JSON.parse((await this.#body(req)).toString('utf8')) } catch { /* 空包 */ }
      const result = await this.onControl?.(payload)
      this.#json(res, 200, { ok: result !== false })
      return
    }

    if (path === '/pet/input' && req.method === 'POST') {
      // 浏览器显示时页面没有控制 token，用长期票承认；Electron 主进程仍走 Bearer
      const ticket = url.searchParams.get('ticket')
      if (!this.#authorized(req) && !this.#ticketValid(ticket)) {
        this.stats.rejected += 1
        this.#json(res, 401, { error: '要带控制 token 或有效页面票据' })
        return
      }
      const body = await this.#body(req)
      try {
        const payload = JSON.parse(body.toString('utf8'))
        this.stats.inputs += 1
        this.onInput(payload)
      } catch { /* 忽略坏包 */ }
      this.#json(res, 200, { ok: true })
      return
    }

    if (path === '/pet/log' && req.method === 'POST') {
      const body = await this.#body(req)
      try {
        this.onLog(JSON.parse(body.toString('utf8')))
      } catch { /* 忽略坏包 */ }
      this.#json(res, 200, { ok: true })
      return
    }

    if (path === '/pet/quit' && req.method === 'POST') {
      this.log.info('Electron 请求结束桌宠')
      // 这是 Electron → Host 的用户退出请求。先立即应答，让 Electron 能继续退出；
      // Host 清理异步进行，失败只记日志，不制造未处理的 Promise rejection。
      this.requestQuit('ui')
      this.#json(res, 200, { ok: true })
      return
    }

    if (path === '/pet/presentation' && req.method === 'GET') {
      this.#json(res, 200, this.getPresentation())
      return
    }
    if (path === '/pet/presentation' && req.method === 'POST') {
      let payload
      try { payload = JSON.parse((await this.#body(req)).toString('utf8')) } catch {
        this.#json(res, 400, { ok: false, reason: 'JSON 写得不对' })
        return
      }
      const result = await this.setPresentation(payload)
      this.#json(res, result.ok ? 200 : 409, result)
      return
    }

    if (path === '/pet/config' && req.method === 'GET') {
      this.#json(res, 200, { config: await this.#uiConfig(), version: this.configVersion })
      return
    }

    if (path === '/pet/urls' && req.method === 'GET') {
      this.#json(res, 200, {
        browser: this.browserUrl,
        dshPage: this.dshPageUrl,
        frames: `${this.baseUrl}/frames?ticket=${this.browserTicket}`,
        events: `${this.baseUrl}/pet/ui-events?ticket=${this.browserTicket}`,
      })
      return
    }

    if (path === '/pet/stream' && req.method === 'GET') {
      this.#json(res, 410, { error: '改用 /pet/config 轮询' })
      return
    }

    this.#json(res, 404, { error: '没有这个地址' })
  }

  /**
   * 铸一张单次帧票据。
   * @param {string | undefined} address 客户端地址。
   * @returns {string} 票据。
   */
  #mintTicket(address) {
    const ticket = randomBytes(24).toString('hex')
    this.tickets.set(ticket, { at: Date.now(), address })
    // 顺手清理过期票据
    for (const [key, value] of this.tickets) {
      if (Date.now() - value.at > TICKET_TTL_MS) this.tickets.delete(key)
    }
    return ticket
  }

  /**
   * 帧流：连上先补一帧当前画面，之后按最新帧投递。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @param {import('node:http').ServerResponse} res 响应。
   * @param {URL} url 地址。
   */
  #serveFrames(req, res, url) {
    const ticket = url.searchParams.get('ticket')
    if (!this.#ticketValid(ticket)) {
      this.stats.rejected += 1
      this.#json(res, 401, { error: '帧票据无效或已过期' })
      return
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-deepfish-frames': 'l2df',
    })
    // 先把响应头送出去：页面那边 fetch 要拿到 headers 才认为连上了，然后才开始收帧。
    res.flushHeaders?.()
    // 每个连接只挂一个 drain 监听：以前是「每帧 write 返回 false 就 once('drain')」，
    // 消费者一慢就积出成千上万个闭包（每个都抓着 res 和 subscription）→ DSH 主进程内存漏光。
    let draining = false
    const onDrain = () => {
      draining = false
      if (!res.destroyed) subscription.resume()
    }
    const subscription = this.frameHub.subscribe({
      write: (frame) => {
        if (res.destroyed) return false
        const header = encodeHeader(frame.width, frame.height)
        // 两段都必须写：header 成功而 pixels 被 && 短路掉，会让页面把下一帧的 header
        // 当成这一帧的像素，整条流从此错位（画面闪烁/破图）。
        const headerOk = res.write(header)
        const pixelsOk = res.write(frame.pixels)
        const ok = headerOk && pixelsOk
        if (!ok) {
          // 消费者落后：不再投递，等 drain 补最新帧（FrameHub 只保留最新一帧）
          if (!draining) {
            draining = true
            res.once('drain', onDrain)
          }
          return false
        }
        this.stats.frames += 1
        return true
      },
    })
    let idle = setTimeout(() => {
      res.end()
    }, FRAME_IDLE_MS)
    idle.unref?.()
    const cleanup = () => {
      clearTimeout(idle)
      idle = null
      res.off('drain', onDrain)
      draining = false
      subscription.unsubscribe()
      this.frameStreams.delete(cleanup)
    }
    this.frameStreams.add(cleanup)
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  /**
   * 静态资源。路径穿越一律拒绝。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @param {import('node:http').ServerResponse} res 响应。
   * @param {string} relative 相对路径。
   */
  #serveUi(req, res, relative) {
    const clean = normalize(relative).replace(/^([/\\])+/, '')
    const root = resolve(this.uiDir)
    const target = resolve(join(root, clean || 'index.html'))
    if (!target.startsWith(root + sep) && target !== root) {
      this.#json(res, 403, { error: '路径不合法' })
      return
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      this.#json(res, 404, { error: '没有这个文件' })
      return
    }
    const type = MIME[extname(target).toLowerCase()] ?? 'application/octet-stream'
    res.writeHead(200, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    createReadStream(target).pipe(res)
  }

  /**
   * 模型文件（moc3 / 贴图 / 物理 JSON）。只有票据能取，且必须落在模型目录里。
   * @param {import('node:http').ServerResponse} res 响应。
   * @param {string} relative 相对模型目录的路径。
   */
  #serveModelFile(res, relative) {
    const file = this.resolveModelFile?.(relative)
    if (!file) {
      this.#json(res, 404, { error: '模型文件不存在' })
      return
    }
    const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
    res.writeHead(200, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    createReadStream(file).pipe(res)
  }

  /**
   * 随插件分发的静态资源（预留）。现在主要给「用户自己放的 Cubism Core」留位置：
   * 先找插件 `ui/vendor/`，再找 `<data>/web-sdk/`——两条路径都不打包进插件。
   * @param {import('node:http').ServerResponse} res 响应。
   * @param {string} relative 相对 vendor 目录的路径。
   */
  #serveVendorFile(res, relative) {
    const clean = normalize(relative).replace(/^([/\\])+/, '')
    const roots = [resolve(this.vendorDir), resolve(this.webSdkDir)]
    for (const root of roots) {
      const target = resolve(join(root, clean))
      if (!target.startsWith(root + sep)) continue
      if (!existsSync(target) || !statSync(target).isFile()) continue
      const type = MIME[extname(target).toLowerCase()] ?? 'application/octet-stream'
      res.writeHead(200, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      createReadStream(target).pipe(res)
      return
    }
    this.#json(res, 404, { error: '没有这个资源（Cubism Core 需要你自己放一份）' })
  }

  /**
   * 配置变了：版本号 +1，让 Electron 下次轮询拿到。
   * @param {any} config 新配置。
   */
  broadcastConfig(config) {
    this.configVersion += 1
    this.lastConfig = config
    this.pushUiEvent({ type: 'config', config })
    this.log.debug('配置版本', this.configVersion)
  }

  /**
   * Electron → Host：用户主动退出请求。
   * 只能由 Electron/用户侧调用；不要把它用于 Host 主动关闭窗口。
   */
  requestQuit(reason) {
    try {
      const result = this.onQuitRequest(reason)
      if (result && typeof result.then === 'function') {
        result.catch((error) => this.log.warn('处理用户退出请求失败', error?.message ?? String(error)))
      }
    } catch (error) {
      this.log.warn('处理用户退出请求失败', error?.message ?? String(error))
    }
  }

  /**
   * Host → Electron：请求桌面 UI 关闭。
   * 与 requestQuit 完全分离，避免「Host stop → requestQuit → Host stop」递归。
   */
  requestShutdown(reason = 'host-stop') {
    this.pushUiEvent({ type: 'host-shutdown', reason })
    return true
  }

  /**
   * 诊断数据。
   * @returns {Record<string, unknown>} 统计。
   */
  diagnostics() {
    return {
      url: this.baseUrl,
      browserUrl: this.browserUrl,
      hello: this.helloSeen,
      configVersion: this.configVersion,
      streams: this.frameStreams.size,
      ...this.stats,
      lastState: this.lastState,
    }
  }

  /** 关闭服务。 */
  async close() {
    for (const cleanup of [...this.frameStreams]) cleanup()
    this.frameStreams.clear()
    this.tickets.clear()
    this.uiTicket = null
    if (!this.server) return
    this.#writeControlFile('stopped')
    const server = this.server
    this.server = null
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise())
      for (const socket of this.sockets ?? []) {
        try {
          socket.destroy()
        } catch { /* ignore */ }
      }
      this.sockets?.clear?.()
      // 兜底：极端情况下 close 回调还是不来
      setTimeout(resolvePromise, 800).unref?.()
    })
  }
}
