/**
 * Agent 事件桥：把 DSH 的 Agent / Session / 工具事件翻译成桌宠事件。
 *
 * 全部逻辑来自原 `hooks/dsh/dafeiyu-hooks/index.js`，但按 DSH 0.2.1-rc.4 的
 * **实际接口**重写并核对过：
 *
 *   - `@deepseek-ai/dsh-scope` 的过滤规则是「未打标签的监听者一律收」，
 *     所以**在 root ctx 上订阅一次就能同时收到 agent 作用域的事件**；
 *     原实现「root + agent.ctx 双订阅再去重」在这里没必要，也就没有重复播报。
 *   - `tools/pre-execute` / `approval/request` / `user-questions/request` 是
 *     waterfall：**必须调用 next()**，否则会卡住工具执行和弹窗。
 *   - 本版本没有 `ctx.jobs.onJobDone`（那是 AsahiMoon 参考项目里的接口，本
 *     DSH 版本不存在）；后台任务用 `tools/pre-execute` + `tools/result` 的心跳覆盖。
 *   - 压缩事件不在 `agent/*` 里，走 `session/event` 的 `compaction/start|end`。
 *
 * 硬性约束（任务书 §6.3）：
 *   - 事件转发失败绝不影响 Agent（全部 try/catch + void promise）；
 *   - 不调用模型、不增加 token；
 *   - 所有定时器在 dispose 时清掉。
 */

const BUILD = /\b(dotnet\s+(build|publish|msbuild)|msbuild|npm\s+run\s+build|yarn\s+build|pnpm\s+build|cargo\s+build|go\s+build|make\b|cmake\s+--build|gradle|mvn|tsc\b|vite\s+build|setup\.ps1)/i
const TEST = /(\bdotnet\s+test\b|\.Tests\b|\bpytest\b|python\S*\s+-m\s+(pytest|unittest)|\bnpm\s+(run\s+)?test\b|\byarn\s+test\b|\bpnpm\s+test\b|\bjest\b|\bvitest\b|\bcargo\s+test\b|\bgo\s+test\b|\bmvn\s+test\b|\bgradle\w*\s+test\b)/i
const FAILED = /(\b[1-9]\d*\s+(failed|failing|errors?)\b|\bFAILED\b|\bFailed!|失败\s*[:：]?\s*[1-9]|Build FAILED|\berror\s+[A-Z]{2,}\d+)/
const PUSH = /\bgit\s+push\b/i

/** 这一轮从收到消息算起超过 3 分钟算「长任务」。 */
const LONG_TASK_MS = 180 * 1000
/** 收到消息 1 分钟还没做完 → 「思考一分钟」。 */
const THINK_LOAD_MS = 60 * 1000
/** 收到消息 3 分钟还没做完 → 「思考超时」。 */
const THINK_TIMEOUT_MS = 3 * 60 * 1000
/** 两次步骤简报至少隔这么久。 */
const BRIEF_GAP_MS = 18 * 1000
/** 一条命令跑这么久还没完，报一次「仍在进行」。 */
const BEAT_AFTER_MS = 60 * 1000
/** 弹出授权/选择后多久没答复 → 「等你」。 */
const WAIT_MS = 90 * 1000

/**
 * 判断是不是子会话（子代理）。
 * @param {any} agent Agent 实例。
 * @returns {boolean} 是否子代理。
 */
export function isSubagent(agent) {
  const header = agent?.session?.header
  if (!header) return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

/**
 * 从 turn-stopping 载荷里判断是不是用户中断。
 * @param {any} payload 载荷。
 * @returns {boolean} 是否中断。
 */
export function wasInterrupted(payload) {
  if (!payload || typeof payload !== 'object') return false
  if (payload.aborted === true || payload.interrupted === true || payload.cancelled === true || payload.canceled === true) return true
  const signal = payload.signal
  if (signal && typeof signal === 'object' && signal.aborted === true) return true
  const why = [payload.reason, payload.cause, payload.stopReason, payload.status, payload.error?.name, payload.error?.message]
    .filter((value) => typeof value === 'string')
    .join(' ')
  return /abort|interrupt|cancel|user[-_ ]?stop|中断|取消/i.test(why)
}

/**
 * 从工具调用里取命令文本。
 * @param {any} exec 执行对象。
 * @returns {string} 命令。
 */
export function commandOf(exec) {
  const args = exec?.arguments
  return args && typeof args === 'object' && typeof args.command === 'string' ? args.command : ''
}

/**
 * 把工具结果拼成文本 + 退出码。
 * @param {any} result 结果。
 * @returns {{ text: string, exitCode: number | null, isError: boolean }} 摘要。
 */
export function outcomeOf(result) {
  const parts = []
  let exitCode = null
  for (const block of result?.content ?? []) {
    if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text)
  }
  const value = result?.value
  if (typeof value === 'string') parts.push(value)
  else if (value && typeof value === 'object') {
    for (const key of ['stdout', 'stderr', 'output', 'text', 'result']) {
      if (typeof value[key] === 'string') parts.push(value[key])
    }
    if (typeof value.exitCode === 'number') exitCode = value.exitCode
    else if (typeof value.exit_code === 'number') exitCode = value.exit_code
  }
  if (result?.isError) parts.push(String(result?.error?.message ?? ''))
  const text = parts.join('\n')
  if (exitCode === null) {
    const match = /\[exit code:\s*(\d+)\]/i.exec(text)
    if (match) exitCode = Number(match[1])
  }
  return { text, exitCode, isError: result?.isError === true }
}

/**
 * 把步骤名截短、去掉括号里的补充说明。
 * @param {unknown} text 原名。
 * @param {number} [limit] 上限。
 * @returns {string} 短名。
 */
export function cleanName(text, limit = 16) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  let value = raw.replace(/[（(][^（）()]*[）)]/g, '').replace(/[（(][^）)]*$/, '')
  value = value.replace(/\s+/g, ' ').replace(/^[\s：:，,。、]+|[\s：:，,。、]+$/g, '') || raw
  return value.length <= limit ? value : value.slice(0, limit - 1).trimEnd() + '…'
}

/**
 * 比较两次任务清单，得出该播报什么。
 * @param {{ content: string, status: string }[] | null} spoken 上次播报的清单。
 * @param {{ content: string, status: string }[]} plan 这次的清单。
 * @returns {[string, Record<string, string>] | null} 事件名与占位符。
 */
export function planNews(spoken, plan) {
  if (!Array.isArray(plan) || plan.length < 2) return null
  const total = plan.length
  const left = plan.filter((item) => item.status !== 'completed').length
  const current = plan.find((item) => item.status === 'in_progress')
  const same = !!spoken && spoken.length === plan.length && spoken.every((item, index) => item.content === plan[index].content)
  if (left === 0) {
    return same && spoken.every((item) => item.status === 'completed') ? null : ['步骤全完', { total: String(total) }]
  }
  if (!same) {
    const first = current ?? plan.find((item) => item.status !== 'completed')
    const done = total - left
    return ['步骤开始', {
      total: String(total),
      left: String(left),
      step: cleanName(first?.content),
      ...(done ? { done: String(done) } : { fresh: '' }),
    }]
  }
  const newly = plan.filter((item, index) => item.status === 'completed' && spoken[index].status !== 'completed')
  if (newly.length) {
    const vars = { step: cleanName(newly[newly.length - 1].content), left: String(left), total: String(total) }
    if (current) vars.next = cleanName(current.content)
    return ['步骤完成', vars]
  }
  const was = spoken.find((item) => item.status === 'in_progress')
  if (current && current.content !== was?.content) return ['步骤接续', { step: cleanName(current.content) }]
  return null
}

export class EventBridge {
  /**
   * @param {{
   *   ctx: any,
   *   log: any,
   *   sendEvent: (name: string, vars?: Record<string, string>) => Promise<unknown>,
   *   getConfig: () => any,
   * }} options 依赖。
   */
  constructor(options) {
    this.ctx = options.ctx
    this.log = options.log
    this.sendEvent = options.sendEvent
    this.getConfig = options.getConfig
    this.disposers = []
    this.turnStart = new Map()
    this.thinkTimers = new Map()
    this.announced = new Set()
    this.toolStarts = new Map()
    this.briefs = new Map()
    this.beats = new Map()
    this.waitTimer = null
    this.started = false
    this.counts = Object.create(null)
    this.superseded = new Map() // dedupe: event name -> last sent ms
  }

  /** 发一个事件（永不抛错、永不阻塞）。 */
  #emit(name, vars) {
    try {
      this.counts[name] = (this.counts[name] ?? 0) + 1
      const promise = this.sendEvent(name, vars)
      if (promise && typeof promise.catch === 'function') {
        promise.catch((error) => this.log.debug('事件转发失败', name, error?.message ?? error))
      }
    } catch (error) {
      this.log.debug('事件转发异常', name, error?.message ?? error)
    }
  }

  /** 注册所有订阅。 */
  start() {
    if (this.started) return
    this.started = true
    const ctx = this.ctx
    const on = (event, handler) => {
      try {
        const dispose = ctx.on(event, handler)
        this.disposers.push(typeof dispose === 'function' ? dispose : () => {})
      } catch (error) {
        this.log.error('订阅事件失败', event, error?.message ?? error)
      }
    }

    // —— Agent 生命周期 ——
    on('agent/created', (payload) => {
      try {
        const agent = payload?.agent
        if (!agent || isSubagent(agent)) return
        if (this.announced.has(agent.id)) return
        this.announced.add(agent.id)
        const resumed = typeof payload?.source === 'string' && /resum|restor|load|hydrat|histor|reopen|continue/i.test(payload.source)
        this.log.info('agent/created', agent.id, 'source=', payload?.source)
        this.#emit(resumed ? '继续会话' : '开工')
      } catch (error) {
        this.log.debug('agent/created 处理失败', error?.message)
      }
    })

    on('agent/inbox/inserted', (payload) => {
      try {
        const agent = payload?.agent
        const id = agent?.id
        if (!id || isSubagent(agent)) return
        this.#clearWait('新消息')
        this.turnStart.set(id, Date.now())
        const brief = this.#briefOf(id)
        brief.turnPlan = false
        this.#emit('收到')
        this.#clearThink(id)
        this.thinkTimers.set(id, [
          this.#timer(() => this.#emit('思考一分钟'), THINK_LOAD_MS),
          this.#timer(() => {
            const timers = this.thinkTimers.get(id)
            if (timers) timers[1] = null
            this.#emit('思考超时')
          }, THINK_TIMEOUT_MS),
        ])
      } catch (error) {
        this.log.debug('inbox 处理失败', error?.message)
      }
    })

    on('agent/turn-stopping', (payload) => {
      try {
        const agent = payload?.agent
        const id = agent?.id
        if (!id || isSubagent(agent)) return
        this.#clearThink(id)
        const started = this.turnStart.get(id)
        this.turnStart.delete(id)
        this.#clearWait('这一轮结束')
        if (wasInterrupted(payload)) {
          this.#emit('中断')
          return
        }
        const brief = this.briefs.get(id)
        if (brief?.turnPlan && brief.plan.length >= 2 && brief.plan.every((item) => item.status === 'completed')) {
          this.log.debug('这一轮清单全做完，不再发「完成」')
          return
        }
        this.#emit(started && Date.now() - started > LONG_TASK_MS ? '长任务完成' : '完成')
      } catch (error) {
        this.log.debug('turn-stopping 处理失败', error?.message)
      }
    })

    on('agent/error', (payload) => {
      try {
        const agent = payload?.agent
        if (agent && isSubagent(agent)) return
        if (agent?.id) this.#clearThink(agent.id)
        this.#clearWait('出错')
        this.#emit('出错')
      } catch (error) {
        this.log.debug('agent/error 处理失败', error?.message)
      }
    })

    // —— 等待用户（waterfall：必须 next()）——
    on('approval/request', (_request, next) => {
      this.#waiting('授权')
      return next()
    })
    on('user-questions/request', (_request, next) => {
      this.#waiting('选择')
      return next()
    })

    // —— 工具执行（waterfall：必须 next()，且绝不能因为桌宠出错而阻塞）——
    on('tools/pre-execute', (exec, next) => {
      try {
        this.#toolStart(exec)
      } catch (error) {
        this.log.debug('pre-execute 处理失败', error?.message)
      }
      return next()
    })

    on('tools/result', (exec, result) => {
      try {
        this.#toolResult(exec, result)
      } catch (error) {
        this.log.debug('tools/result 处理失败', error?.message)
      }
    })

    // —— 会话事件：任务清单 / 压缩 / 授权结果 ——
    on('session/event', (session, event) => {
      try {
        this.#sessionEvent(session, event)
      } catch (error) {
        this.log.debug('session/event 处理失败', error?.message)
      }
    })

    // —— 子任务 ——
    on('subagent/end', (info) => {
      try {
        const parent = info?.parent
        if (parent && isSubagent(parent)) return
        this.#emit('子任务完成')
      } catch (error) {
        this.log.debug('subagent/end 处理失败', error?.message)
      }
    })

    this.log.info('事件桥已挂上', this.disposers.length, '个订阅')
  }

  /** 建一个 unref 的定时器并记下来。 */
  #timer(fn, ms) {
    const timer = setTimeout(() => {
      try {
        fn()
      } catch (error) {
        this.log.debug('定时器回调失败', error?.message)
      }
    }, ms)
    timer.unref?.()
    return timer
  }

  #clearThink(id) {
    for (const timer of this.thinkTimers.get(id) ?? []) clearTimeout(timer)
    this.thinkTimers.delete(id)
  }

  #clearAllThink() {
    for (const id of [...this.thinkTimers.keys()]) this.#clearThink(id)
  }

  /** 开始「等你」计时。 */
  #waiting(kind) {
    this.#clearWait('重新计时')
    this.log.debug(`等你计时开始（${kind}，${WAIT_MS / 1000} 秒）`)
    this.waitTimer = this.#timer(() => {
      this.waitTimer = null
      this.#emit('等你')
    }, WAIT_MS)
  }

  #clearWait(why) {
    if (!this.waitTimer) return
    clearTimeout(this.waitTimer)
    this.waitTimer = null
    this.log.debug('等你计时取消', why)
  }

  #briefOf(id) {
    if (!this.briefs.has(id)) this.briefs.set(id, { plan: [], spoken: null, last: 0, timer: null, turnPlan: false })
    return this.briefs.get(id)
  }

  /** 简报到点检查。 */
  #briefDue(id) {
    const state = this.#briefOf(id)
    const news = planNews(state.spoken, state.plan)
    if (!news) return
    const wait = BRIEF_GAP_MS - (Date.now() - state.last)
    if (wait > 0) {
      if (!state.timer) {
        state.timer = this.#timer(() => {
          state.timer = null
          this.#briefDue(id)
        }, wait)
      }
      return
    }
    state.spoken = state.plan.map((item) => ({ ...item }))
    state.last = Date.now()
    this.#emit(news[0], news[1])
    this.#pushThink(id)
  }

  /** 简报时顺延「思考超时」。 */
  #pushThink(id) {
    if (!this.turnStart.has(id)) return
    const timers = this.thinkTimers.get(id) ?? []
    if (timers[1]) clearTimeout(timers[1])
    timers[1] = this.#timer(() => {
      const current = this.thinkTimers.get(id)
      if (current) current[1] = null
      this.#emit('思考超时')
    }, THINK_TIMEOUT_MS)
    this.thinkTimers.set(id, timers)
  }

  #toolStart(exec) {
    const command = commandOf(exec)
    const args = exec?.arguments
    const desc = args && typeof args === 'object' && typeof args.description === 'string' ? args.description : ''
    const callId = String(exec?.callId ?? '')
    if (callId) this.toolStarts.set(callId, Date.now())
    const agent = exec?.agent
    if (!command || (agent && isSubagent(agent))) return
    const stage = BUILD.test(command) ? '编译中' : TEST.test(command) ? '测试中' : PUSH.test(command) ? '推送中' : null
    if (stage) this.#emit(stage)
    const step = cleanName(desc)
    if (callId) {
      this.beats.set(callId, {
        timer: this.#timer(() => this.#beat(callId, agent?.id, step), BEAT_AFTER_MS),
      })
    }
  }

  #beat(callId, agentId, desc) {
    this.beats.delete(callId)
    const state = agentId ? this.#briefOf(agentId) : null
    const current = state?.turnPlan ? state.plan.find((item) => item.status === 'in_progress') : null
    const step = current ? cleanName(current.content) : desc
    if (!step || (state && Date.now() - state.last < BRIEF_GAP_MS)) return
    if (state) state.last = Date.now()
    this.#emit('仍在进行', { step })
    if (agentId) this.#pushThink(agentId)
  }

  #toolResult(exec, result) {
    this.#clearWait('工具有结果了')
    const callId = String(exec?.callId ?? '')
    const beat = this.beats.get(callId)
    if (beat) {
      clearTimeout(beat.timer)
      this.beats.delete(callId)
    }
    const command = commandOf(exec)
    const started = this.toolStarts.get(callId)
    this.toolStarts.delete(callId)
    if (!command) return
    const agent = exec?.agent
    if (agent && isSubagent(agent)) return
    const summary = outcomeOf(result)
    const failed = summary.isError || (summary.exitCode !== null && summary.exitCode !== 0)
    const isBuild = BUILD.test(command)
    const isTest = TEST.test(command)
    this.log.debug('tool-end', {
      name: exec?.name,
      exit: summary.exitCode,
      ms: started === undefined ? null : Date.now() - started,
      failed,
    })
    if (failed) {
      this.#emit(isBuild || isTest ? '编译失败' : '出错')
      return
    }
    if (isTest) this.#emit(FAILED.test(summary.text) ? '编译失败' : '测试通过')
  }

  #sessionEvent(session, event) {
    if (!event || typeof event !== 'object') return
    const data = event.data ?? {}
    const agent = this.ctx?.get?.('agents')?.get?.(session?.id)
    if (event.type === 'approval/decided') {
      this.#clearWait('授权已决定')
      return
    }
    if (event.type === 'todo/write') {
      const todos = Array.isArray(data.todos) ? data.todos : []
      if (agent && isSubagent(agent)) return
      const id = session?.id
      if (!id) return
      const state = this.#briefOf(id)
      state.plan = todos.map((item) => ({ content: String(item?.content ?? ''), status: String(item?.status ?? 'pending') }))
      state.turnPlan = true
      this.#briefDue(id)
      return
    }
    if (event.type === 'compaction/start') {
      this.#emit('压缩开始')
      return
    }
    if (event.type === 'compaction/end') {
      if (!data.error) this.#emit('压缩完成')
    }
  }

  /**
   * 诊断数据。
   * @returns {Record<string, unknown>} 统计。
   */
  stats() {
    return {
      started: this.started,
      subscriptions: this.disposers.length,
      counts: { ...this.counts },
      agents: this.announced.size,
      pendingWait: !!this.waitTimer,
      pendingBeats: this.beats.size,
    }
  }

  /** 卸载：清掉全部订阅和定时器。 */
  dispose() {
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose()
      } catch { /* ignore */ }
    }
    this.#clearAllThink()
    this.#clearWait('插件卸载')
    for (const beat of this.beats.values()) clearTimeout(beat.timer)
    this.beats.clear()
    for (const state of this.briefs.values()) if (state.timer) clearTimeout(state.timer)
    this.briefs.clear()
    this.turnStart.clear()
    this.started = false
  }
}
