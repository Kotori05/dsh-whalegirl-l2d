/**
 * DeepFish 运行时 HTTP 客户端。
 *
 * 沿用现有 `HttpApi.cs` 的安全模型：只连 127.0.0.1、每个请求带
 * `Authorization: Bearer <api.json 里的 token>`、不带 Origin（浏览器才会带，
 * 运行时会拒掉带 Origin 的请求）。token 只存在内存里，不写日志。
 *
 * api.json 由运行时启动时生成，形如：
 *   { "url": "http://127.0.0.1:39555", "port": 39555, "token": "…" }
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 默认请求超时。 */
const DEFAULT_TIMEOUT_MS = 20000

export class BackendClient {
  /**
   * @param {{ runtimeRoot: string, log: any, fetchImpl?: typeof fetch }} options 依赖。
   */
  constructor(options) {
    this.runtimeRoot = options.runtimeRoot
    this.log = options.log
    this.fetchImpl = options.fetchImpl ?? fetch
    this.url = null
    this.token = null
    this.apiFile = join(this.runtimeRoot, 'api.json')
    this.lastError = null
    this.capabilities = null
  }

  /** 有没有可用的连接信息。 */
  get ready() {
    return !!this.url && !!this.token
  }

  /**
   * 读 api.json（不管运行时是否在线）。
   * @returns {boolean} 是否读到。
   */
  reload() {
    if (!existsSync(this.apiFile)) return false
    try {
      const parsed = JSON.parse(readFileSync(this.apiFile, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return false
      const url = typeof parsed.url === 'string' ? parsed.url.replace(/\/+$/, '') : null
      const token = typeof parsed.token === 'string' ? parsed.token : null
      if (!url || !token) return false
      // 只接受本机回环地址，别被 api.json 里写的外部地址带去别的机器
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) {
        this.log?.warn('api.json 里的地址不是本机回环，忽略', url)
        return false
      }
      const changed = this.url !== url || this.token !== token
      this.url = url
      this.token = token
      if (changed) this.log?.info('已读到运行时接口', url)
      return true
    } catch (error) {
      this.log?.debug('api.json 读不了', error?.message)
      return false
    }
  }

  /**
   * 等到运行时接口就绪。
   * @param {{ timeoutMs?: number, intervalMs?: number, signal?: AbortSignal }} [options] 选项。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async waitUntilReady(options = {}) {
    const timeout = options.timeoutMs ?? 20000
    const interval = options.intervalMs ?? 500
    const started = Date.now()
    while (Date.now() - started < timeout) {
      if (options.signal?.aborted) return false
      if (this.reload()) {
        try {
          await this.request('/', { method: 'GET', timeoutMs: 3000 })
          this.log?.info('运行时接口就绪')
          return true
        } catch (error) {
          this.lastError = error?.message ?? String(error)
        }
      }
      await new Promise((resolve) => setTimeout(resolve, interval))
    }
    this.log?.warn('等运行时接口超时', this.lastError ?? '')
    return false
  }

  /**
   * 发一个请求。
   * @param {string} path 路径（以 / 开头）。
   * @param {{ method?: string, body?: unknown, rawBody?: string, timeoutMs?: number, signal?: AbortSignal }} [options] 选项。
   * @returns {Promise<any>} 解析后的 JSON。
   */
  async request(path, options = {}) {
    if (!this.reload() && !this.ready) throw new Error('运行时接口还没就绪（api.json 不存在或读不出来）')
    const url = this.url + path
    const controller = new AbortController()
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeout)
    timer.unref?.()
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason)
      else options.signal.addEventListener('abort', () => controller.abort(options.signal.reason), { once: true })
    }
    // 运行时的 C# 侧把请求头名统一小写比较，这里用小写 authorization 就够。
    const headers = { authorization: `Bearer ${this.token}` }
    let body
    if (options.rawBody !== undefined) {
      headers['Content-Type'] = 'text/plain; charset=utf-8'
      body = options.rawBody
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(options.body)
    }
    try {
      const response = await this.fetchImpl(url, {
        method: options.method ?? (body === undefined ? 'GET' : 'POST'),
        headers,
        body,
        signal: controller.signal,
      })
      const text = await response.text()
      const payload = text ? safeJson(text) : null
      if (!response.ok) {
        const message = payload?.error ?? `HTTP ${response.status}`
        const error = new Error(message)
        error.status = response.status
        throw error
      }
      return payload
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 读工具清单（MCP 格式：name/description/inputSchema）。
   * @returns {Promise<any[]>} 工具列表。
   */
  async tools() {
    const list = await this.request('/tools', { timeoutMs: 15000 })
    return Array.isArray(list) ? list : []
  }

  /**
   * 调一个工具。
   * @param {string} name 工具名。
   * @param {unknown} args 参数。
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options] 选项。
   * @returns {Promise<{ content: any[], isError?: boolean }>} 工具结果。
   */
  async call(name, args, options = {}) {
    const payload = await this.request(`/call/${encodeURIComponent(name)}`, {
      method: 'POST',
      body: args ?? {},
      timeoutMs: options.timeoutMs ?? 120000,
      signal: options.signal,
    })
    return normalizeResult(payload)
  }

  /**
   * 读状态（GET / 等价于 get_state）。
   * @returns {Promise<any>} 状态。
   */
  async state() {
    const payload = await this.request('/', { timeoutMs: 8000 })
    return pickState(normalizeResult(payload))
  }

  /**
   * 说一句话（POST /say 的原生文本体）。
   * @param {string} text 文本。
   * @returns {Promise<any>} 结果。
   */
  async say(text) {
    return normalizeResult(await this.request('/say', {
      method: 'POST',
      rawBody: String(text ?? ''),
      timeoutMs: 60000,
    }))
  }

  /**
   * 发一个事件（POST /call/event，dafeiyu-hooks 用的就是它）。
   * @param {string} name 事件名（events.txt 里的）。
   * @param {Record<string, string>} [vars] 占位符。
   * @returns {Promise<any>} 结果。
   */
  async sendEvent(name, vars) {
    return this.call('event', vars ? { name, vars } : { name })
  }

  /**
   * 读运行时能力（打过补丁的 headless 版本才有这个接口）。
   * @returns {Promise<any | null>} 能力描述；旧版本返回 null。
   */
  async capabilities() {
    try {
      const payload = await this.request('/runtime/capabilities', { timeoutMs: 4000 })
      this.capabilities = payload
      return payload
    } catch (error) {
      if (error?.status === 404) {
        this.capabilities = { headless: false, frames: false, legacy: true }
        return this.capabilities
      }
      return null
    }
  }

  /**
   * 诊断信息。
   * @returns {Record<string, unknown>} 状态。
   */
  stats() {
    return {
      ready: this.ready,
      url: this.url,
      apiFile: this.apiFile,
      lastError: this.lastError,
      capabilities: this.capabilities,
    }
  }
}

/**
 * 容错 JSON 解析。
 * @param {string} text 文本。
 * @returns {any} 解析结果或原文。
 */
function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * 把运行时返回值收敛成 `{ content, isError }`。
 * @param {any} payload 任意返回。
 * @returns {{ content: any[], isError?: boolean }} 结果。
 */
export function normalizeResult(payload) {
  if (!payload || typeof payload !== 'object') return { content: [{ type: 'text', text: String(payload ?? '') }] }
  if (Array.isArray(payload.content)) {
    return { content: payload.content, ...(payload.isError ? { isError: true } : {}) }
  }
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

/**
 * 从工具结果里挑出状态主体（`get_state` 返回的是一段 JSON 文本）。
 * @param {{ content: any[] }} result 工具结果。
 * @returns {any} 状态对象。
 */
export function pickState(result) {
  const blocks = result?.content ?? []
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      try {
        return JSON.parse(block.text)
      } catch {
        continue
      }
    }
  }
  return null
}
