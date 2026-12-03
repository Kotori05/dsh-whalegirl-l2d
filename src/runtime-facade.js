/**
 * 运行时门面：把「原生 HTTP 运行时」和「纯 JS 运行时」收敛成同一个接口。
 *
 * 上面的工具适配器、事件桥不需要知道背后是哪种运行时——它们只看到
 * `ready` / `call()` / `sendEvent()` / `tools()` / `state()`。
 *
 * 模式：
 *   `full` / `prototype` → 走 native（运行时 HTTP API 或 Host 直驱渲染器）
 *   `web`                → 走内置 JS 运行时（**不依赖任何 exe**）
 */
export class RuntimeFacade {
  /**
   * @param {{
   *   log: any,
   *   backend: any,
   *   webRuntime: any,
   *   getMode: () => string,
   * }} options 依赖。
   */
  constructor(options) {
    this.log = options.log
    this.backend = options.backend
    this.webRuntime = options.webRuntime
    this.getMode = options.getMode
    /** 调用工具前的钩子（用于「按需拉起桌宠」）。 */
    this.beforeCall = options.beforeCall ?? null
  }

  /** 当前模式。 */
  get mode() {
    return this.getMode()
  }

  /** 是不是纯 JS 模式。 */
  get isWeb() {
    return this.mode === 'web'
  }

  /** 能不能接工具/事件。 */
  get ready() {
    if (this.isWeb) return !!this.webRuntime
    return !!this.backend?.ready
  }

  /**
   * 调一个工具。
   * @param {string} name 工具名。
   * @param {any} args 参数。
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options] 选项。
   * @returns {Promise<{ content: any[], isError?: boolean }>} 结果。
   */
  async call(name, args, options) {
    if (this.beforeCall) {
      try { await this.beforeCall(name) } catch { /* 拉起失败不阻断工具调用 */ }
    }
    if (this.isWeb) {
      if (!this.webRuntime) throw new Error('web 运行时没启动')
      if (options?.signal?.aborted) throw new Error('已取消')
      return this.webRuntime.call(name, args)
    }
    return this.backend.call(name, args, options)
  }

  /**
   * 发一个事件（Agent 工作事件 → 角色反应）。
   * @param {string} name 事件名。
   * @param {Record<string, string>} [vars] 占位符。
   * @returns {Promise<any>} 结果。
   */
  async sendEvent(name, vars) {
    if (this.isWeb) {
      if (!this.webRuntime) return null
      return this.webRuntime.event(name, vars)
    }
    if (!this.backend?.ready) return null
    return this.backend.sendEvent(name, vars)
  }

  /**
   * 读工具表。
   * @returns {Promise<any[]>} 工具列表（web 模式返回空，调用方会退回静态表）。
   */
  async tools() {
    if (this.isWeb) return []
    return this.backend.tools()
  }

  /**
   * 读运行状态。
   * @returns {Promise<any>} 状态；web 模式直接给同步快照。
   */
  async state() {
    if (this.isWeb) return this.webRuntime?.state() ?? null
    return this.backend.state()
  }

  /** 诊断。 */
  stats() {
    return {
      mode: this.mode,
      ready: this.ready,
      native: this.isWeb ? null : this.backend?.stats?.() ?? null,
      web: this.isWeb ? this.webRuntime?.stats?.() ?? null : null,
    }
  }
}
