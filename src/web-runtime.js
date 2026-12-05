/**
 * 纯 JavaScript 角色运行时（`runtimeMode: 'web'`）—— **不依赖任何 exe**。
 *
 * 这是「不依赖 exe」这条目标的落地：装好插件就能用，不需要 FishPet.exe、
 * 不需要 l2d-render.exe、不需要 .NET 10、不需要 Cubism SDK。
 *
 * 它做三件事：
 *   1. 实现 16 个工具里**能在纯 JS 里诚实实现**的那些（说话、显隐、状态、穿戴、
 *      记忆、羁绊、番茄钟、设置、最近事件……）；
 *   2. 把 DSH 的 Agent 事件翻成台词与情绪，推给桌面页面；
 *   3. 状态全部落在 `<DSH_HOME>/deepfish/data/web/`，升级插件不丢。
 *
 * 它**不假装**能做到的：Live2D 骨骼动画、离屏渲染（照镜子/回看截图）。这些
 * 在 web 模式下返回明确说明，而不是编一张假图。原生模式（有 exe）时走原来的
 * HTTP 运行时，能力无损。
 *
 * 角色的「画」由页面负责（`ui/web-character.js`，程序化矢量角色）。
 */
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './atomic.js'
import { parsePerformance } from './action-cues.js'
import { PerformancePlayer } from './performance-player.js'

/** 体型。 */
const SHAPES = {
  small: { label: '小只', headTop: 0.12, zoom: 1 },
  chibi: { label: 'Q 版', headTop: 0.16, zoom: 1.12 },
  full: { label: '全身', headTop: 0.2, zoom: 0.92 },
}

/** 衣服与配饰（和 C# 侧 `Outfit` 同名，视觉上由页面画）。 */
export const OUTFIT = Object.freeze({
  clothes: ['长裙', '胸口衣服', '脱鞋', '收起尾巴'],
  accessories: ['黑框眼镜', '单片眼镜', '钢盆', '兔牙'],
})

/** 默认设置。字段名对齐 C# 的 `update_settings`。 */
const DEFAULT_SETTINGS = Object.freeze({
  shape: 'small',
  fps: 60,
  scale: 1.5,
  bubble_scale: 1,
  bubble_seconds: 0,
  hide_on_fullscreen: true,
  follow_mouse: true,
  taskbar_cover: true,
  start_hidden: true,
  keep_on_screen: false,
  idle_seconds: 300,
  check_updates: false,
  coax_sleep: false,
  coax_lunch: false,
  sleep_at: '00:30',
  lunch_at: '11:30',
  birthday: '',
  tex_scale: 0.5,
  music_dance: true,
  dance_music_apps: '',
  dance_music_apps_enabled: true,
  dance_browser: false,
  dance_strength: 'soft',
  outfit: [],
  activity: 0,
  hidden: true,
})

/** 每类事件几句自己的台词（不复制原项目的台词文件，避免许可与文字漂移）。 */
const DIALOGUE = Object.freeze({
  授权: [
    { text: '老大，这儿要你点个头。', mood: 'think' },
    { text: '需要你确认一下哦。', mood: 'think' },
  ],
  选择: [
    { text: '老大，等你做个选择呀。', mood: 'think' },
  ],
  等你: [
    { text: '我这边停下来等你啦。', mood: 'idle' },
    { text: '还在吗？我等着呢。', mood: 'idle' },
  ],
  收到: [
    { text: '收到，我看看。', mood: 'think' },
    { text: '来了来了。', mood: 'happy' },
  ],
  开工: [
    { text: '老大，开工啦。', mood: 'happy' },
    { text: '今天也一起加油。', mood: 'happy' },
  ],
  继续会话: [
    { text: '又见面了，接着来。', mood: 'happy' },
  ],
  完成: [
    { text: '搞定啦，老大。', mood: 'happy' },
    { text: '这一轮收工。', mood: 'happy' },
  ],
  中断: [
    { text: '好，那就先停这儿。', mood: 'idle' },
  ],
  出错: [
    { text: '哎呀，好像出错了。', mood: 'sad' },
    { text: '这里卡住了，我看看。', mood: 'sad' },
  ],
  编译中: [
    { text: '开始编译了，稍等。', mood: 'think' },
  ],
  测试中: [
    { text: '跑测试咯。', mood: 'think' },
  ],
  推送中: [
    { text: '推上去了。', mood: 'happy' },
  ],
  编译失败: [
    { text: '编译没过，我看看报错。', mood: 'sad' },
  ],
  测试通过: [
    { text: '测试全绿，漂亮。', mood: 'happy' },
  ],
  子任务完成: [
    { text: '一个小帮手回来了。', mood: 'happy' },
  ],
  压缩开始: [
    { text: '我把前面的内容理一理。', mood: 'think' },
  ],
  压缩完成: [
    { text: '整理好了。', mood: 'happy' },
  ],
  思考一分钟: [
    { text: '还在想……', mood: 'think' },
  ],
  思考超时: [
    { text: '这题有点难，再给我点时间。', mood: 'think' },
  ],
  仍在进行: [
    { text: '{step} 还在跑，别急。', mood: 'think' },
  ],
  步骤开始: [
    { text: '一共 {total} 步，先做「{step}」。', mood: 'think' },
  ],
  步骤完成: [
    { text: '「{step}」好了，还剩 {left} 步。', mood: 'happy' },
  ],
  步骤接续: [
    { text: '接着做「{step}」。', mood: 'think' },
  ],
  步骤全完: [
    { text: '{total} 步全做完了！', mood: 'happy' },
  ],
  长任务完成: [
    { text: '这活儿不小，总算做完了。', mood: 'happy' },
  ],
  点: [
    { text: '诶？', mood: 'happy' },
  ],
  摸头: [
    { text: '唔……', mood: 'happy' },
  ],
  拖动: [
    { text: '哇，慢点慢点。', mood: 'happy' },
  ],
})

/** 心情持续多久（毫秒）。 */
const MOOD_MS = 6000
/** 最近事件最多留多少条。 */
const RECENT_KEEP = 50

/**
 * 把模板里的 `{key}` 换成占位符值。
 * @param {string} template 模板。
 * @param {Record<string, string>} [vars] 占位符。
 * @returns {string} 结果。
 */
export function fill(template, vars) {
  if (!vars) return template
  return String(template).replace(/\{(\w+)\}/g, (whole, key) => (vars[key] !== undefined ? String(vars[key]) : whole))
}

/**
 * 挑一条台词。
 * @param {string} name 事件名。
 * @param {Record<string, string>} [vars] 占位符。
 * @returns {{ text: string, mood: string } | null} 台词。
 */
export function lineFor(name, vars) {
  const lines = DIALOGUE[name]
  if (!Array.isArray(lines) || lines.length === 0) return null
  const line = lines[Math.floor(Math.random() * lines.length)]
  return { text: fill(line.text, vars), mood: line.mood ?? 'idle' }
}

/**
 * 纯 JS 角色运行时。
 */
export class WebRuntime extends EventEmitter {
  /**
   * @param {{ dirs: any, log: any, config?: () => any }} options 依赖。
   */
  constructor(options) {
    super()
    this.log = options.log
    this.getConfig = options.config ?? (() => ({}))
    this.dir = join(options.dirs.data, 'web')
    this.settingsFile = join(this.dir, 'settings.json')
    this.affectionFile = join(this.dir, 'affection.json')
    this.memoryFile = join(this.dir, 'memory.json')
    this.recentFile = join(this.dir, 'recent.json')
    this.ready = true
    this.quit = false
    this.recent = []
    this.nextId = 1
    this.moodTimer = null
    this.mood = 'idle'
    this.saying = 0
    this.settings = { ...DEFAULT_SETTINGS }
    this.activities = new Set()
    this.sceneOutfit = []
    this.temporaryOutfit = []
    this.performance = new PerformancePlayer({
      send: (event) => this.emit('performance', event),
      setTemporaryOutfit: (outfit) => { this.sceneOutfit = outfit; this.syncTemporaryOutfit() },
      canAutoplay: () => !this.settings.hidden && !this.quit &&
        !(this.focus.phase === 'work' && this.focus.endsAt > Date.now()) && (options.canAutoplay?.() ?? true),
      idleSeconds: () => this.settings.idle_seconds,
      log: this.log,
      random: options.random,
    })
    /** @type {{ score: number, level: number, lastAt: number }} */
    this.affection = { score: 0, level: 0, lastAt: 0 }
    /** @type {{ items: any[] }} */
    this.memory = { items: [] }
    this.focus = { phase: 'none', startedAt: 0, endsAt: 0 }
  }

  /** 载入落盘状态（坏了就用默认值，不抛）。 */
  load() {
    mkdirSync(this.dir, { recursive: true })
    const settings = readJsonSafe(this.settingsFile, null)
    const startHidden = this.getConfig().startHidden ?? DEFAULT_SETTINGS.start_hidden
    this.settings = { ...DEFAULT_SETTINGS, start_hidden: startHidden, hidden: startHidden, ...settings }
    const affection = readJsonSafe(this.affectionFile, null)
    if (affection && typeof affection === 'object') this.affection = { score: 0, level: 0, lastAt: 0, ...affection }
    const memory = readJsonSafe(this.memoryFile, null)
    if (memory && Array.isArray(memory.items)) {
      this.memory = { items: memory.items }
      this.nextId = Number(memory.nextId) || memory.items.length + 1
    }
    const recent = readJsonSafe(this.recentFile, null)
    if (Array.isArray(recent)) this.recent = recent.slice(-RECENT_KEEP)
    this.log?.info?.('web 运行时已载入', { dir: this.dir, wearing: this.settings.outfit.length, memory: this.memory.items.length })
    return this
  }

  /** 存设置。 */
  #saveSettings() {
    try {
      writeJsonAtomic(this.settingsFile, this.settings)
    } catch (error) {
      this.log?.warn?.('web 设置存不下来', error?.message)
    }
  }

  /** 存羁绊。 */
  #saveAffection() {
    try {
      writeJsonAtomic(this.affectionFile, this.affection)
    } catch { /* ignore */ }
  }

  /** 存记忆。 */
  #saveMemory() {
    try {
      writeJsonAtomic(this.memoryFile, { ...this.memory, nextId: this.nextId })
    } catch { /* ignore */ }
  }

  /** 存最近事件。 */
  #saveRecent() {
    try {
      writeJsonAtomic(this.recentFile, this.recent.slice(-RECENT_KEEP))
    } catch { /* ignore */ }
  }

  syncTemporaryOutfit() {
    const permanent = this.settings.outfit
    const glasses = ['黑框眼镜', '单片眼镜']
    const candidates = this.activities.size ? [...this.sceneOutfit, '黑框眼镜'] : this.sceneOutfit
    let hasGlasses = glasses.some((item) => permanent.includes(item))
    const next = []
    for (const item of new Set(candidates)) {
      if (!OUTFIT.accessories.includes(item) || permanent.includes(item)) continue
      if (glasses.includes(item)) {
        if (hasGlasses) continue
        hasGlasses = true
      }
      next.push(item)
    }
    if (next.length === this.temporaryOutfit.length && next.every((item) => this.temporaryOutfit.includes(item))) return
    const previous = this.temporaryOutfit
    this.temporaryOutfit = next
    this.emit('temporary-outfit', { wearing: next, previous })
  }

  /** 交互、工具、工作事件让正在进行的自主演出退场。 */
  interruptIdle() {
    this.performance.interruptIdle()
    this.performance.deferIdle()
  }

  /** 推一条事件或交互台词，不盖住用户请求的演出。 */
  bubble(text, seconds) {
    const lines = String(text ?? '').split(/\n+/).map((line) => line.trim()).filter(Boolean)
    if (!lines.length || this.performance.activeSpeech) return
    this.interruptIdle()
    this.performance.clearCaption()
    this.saying = Date.now()
    this.emit('bubble', { text: lines.join('\n'), seconds: seconds ?? this.settings.bubble_seconds })
  }

  /**
   * 设一个持续一段时间的心情（页面据此改表情/姿态）。
   * @param {string} mood mood 名。
   * @param {number} [ms] 持续毫秒。
   */
  setMood(mood, ms = MOOD_MS) {
    if (this.performance.activeSpeech) return
    this.mood = mood
    if (this.moodTimer) clearTimeout(this.moodTimer)
    this.moodTimer = setTimeout(() => {
      this.mood = 'idle'
      this.moodTimer = null
      this.emit('mood', { mood: 'idle', seconds: 0 })
    }, ms)
    this.moodTimer.unref?.()
    this.emit('mood', { mood, seconds: Math.round(ms / 1000) })
  }

  /**
   * 记一条「用户对我做了什么」。
   * @param {any} input 交互事件。
   */
  noteInput(input) {
    if (!input || typeof input !== 'object') return
    if (input.action === 'dismiss-bubble') {
      this.performance.dismiss(input.performanceId)
      return
    }
    const purposeful = ['tap', 'stroke', 'drag', 'hover'].includes(input.action)
    if (purposeful) this.interruptIdle()
    const entry = {
      seq: this.recent.length + 1,
      at: Date.now(),
      kind: String(input.action ?? 'unknown'),
      zone: typeof input.zone === 'string' ? input.zone : undefined,
      detail: input.progress !== undefined ? { progress: input.progress } : undefined,
    }
    this.recent.push(entry)
    if (this.recent.length > RECENT_KEEP) this.recent.splice(0, this.recent.length - RECENT_KEEP)
    this.#saveRecent()
    // 摸头/摸尾巴要有反馈（以前只记了状态，看不出任何反应）
    if (!this.performance.activeSpeech && (input.action === 'tap' || input.action === 'stroke')) {
      const zone = entry.zone
      const lines = zone === 'head' || zone === 'face'
        ? ['嘿嘿…', '嗯？', '别揉啦～']
        : zone === 'tail'
          ? ['尾巴不能乱摸！', '唔…', '痒！']
          : zone === 'skirt'
            ? ['呀！', '别掀裙子啦']
            : ['嗯哼？']
      const text = lines[Math.floor(Math.random() * lines.length)]
      this.emit('bubble', { text, seconds: 3 })
      this.emit('mood', { mood: zone === 'tail' ? 'surprised' : 'happy', seconds: 4 })
    }

    // 触摸会给一点点羁绊
    if (input.action === 'stroke' || input.action === 'tap' || input.action === 'hover') {
      this.affection.score = Math.min(200, this.affection.score + 1)
      this.affection.level = Math.min(4, Math.floor(this.affection.score / 40))
      this.affection.lastAt = Date.now()
      this.#saveAffection()
    }
    const line = purposeful ? lineFor(input.action === 'stroke' ? '摸头' : input.action === 'drag' ? '拖动' : '点') : null
    if (line) {
      this.bubble(line.text)
      this.setMood(line.mood)
    }
  }

  /**
   * 处理一个 DSH 事件（和原生运行时的 `/call/event` 等价）。
   * @param {string} name 事件名。
   * @param {Record<string, string>} [vars] 占位符。
   * @returns {{ content: any[] }} 工具结果形状（保持和原生一致）。
   */
  event(name, vars) {
    const line = lineFor(name, vars)
    if (!line) {
      this.log?.debug?.('web 运行时没有这个事件的台词', name)
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, spoke: false }) }] }
    }
    this.bubble(line.text)
    this.setMood(line.mood)
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, said: line.text }) }] }
  }

  /** 当前完整状态（`get_state` 的返回体）。 */
  state() {
    return {
      mode: 'web',
      shape: this.settings.shape,
      shapeLabel: SHAPES[this.settings.shape]?.label ?? '小只',
      wearing: this.settings.outfit,
      fps: this.settings.fps,
      scale: this.settings.scale,
      bubble_scale: this.settings.bubble_scale,
      bubble_seconds: this.settings.bubble_seconds,
      hidden: this.settings.hidden,
      start_hidden: this.settings.start_hidden,
      follow_mouse: this.settings.follow_mouse,
      tex_scale: this.settings.tex_scale,
      keep_on_screen: this.settings.keep_on_screen,
      hide_on_fullscreen: this.settings.hide_on_fullscreen,
      idle_seconds: this.settings.idle_seconds,
      activity: this.activities.size,
      saying: this.performance.activeSpeech || Date.now() - this.saying < 4000,
      mood: this.mood,
      affection: { score: this.affection.score, level: this.affection.level, levels: ['初识', '磨合', '同频', '默契', '羁绊'] },
      focus: { phase: this.focus.phase, endsAt: this.focus.endsAt || null },
      memory: { count: this.memory.items.filter((item) => !item.forgottenAt).length },
      recent: this.recent.slice(-10),
      // 明确告诉模型：这是纯 JS 模式，哪些能力没有
      capabilities: { live2d: false, mirror: false, lookBack: false, touch: true, renderer: 'web' },
      update: null,
      trouble: null,
    }
  }

  /**
   * 工具调用入口（返回形状和原生运行时一致：`{content:[{type:'text',text}]}`）。
   * @param {string} name 工具名。
   * @param {any} args 参数。
   * @returns {Promise<{ content: any[], isError?: boolean }>} 结果。
   */
  wake() {
    this.quit = false
    if (this.settings.hidden) {
      this.settings.hidden = false
      this.#saveSettings()
    }
    this.emit('hidden', { value: false })
    this.performance.deferIdle()
  }

  async call(name, args = {}) {
    const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
    const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true })
    switch (name) {
      case 'say': {
        if (typeof args.text !== 'string' || !args.text.trim()) return fail('say.text 不能为空')
        const parsed = parsePerformance(args.text)
        if (!parsed.lines.length) return fail(parsed.unknown.length ? `未识别动作：${parsed.unknown.join('、')}` : '没有可演出的台词或动作')
        this.wake()
        const started = await this.performance.play(parsed, { seconds: this.settings.bubble_seconds })
        return text({ ok: started, lines: parsed.lines.length, ...(parsed.unknown.length && { note: `未识别动作：${parsed.unknown.join('、')}` }) })
      }
      case 'show': {
        this.wake()
        this.bubble('来啦。')
        return text({ ok: true, hidden: false })
      }
      case 'hide': {
        this.performance.stop()
        this.settings.hidden = true
        this.#saveSettings()
        this.emit('hidden', { value: true })
        return text({ ok: true, hidden: true })
      }
      case 'quit': {
        this.performance.stop()
        this.quit = true
        this.bubble('那我先退下啦。')
        this.emit('quit')
        return text({ ok: true, quit: true })
      }
      case 'get_state':
        return text(this.state())
      case 'dress': {
        // wearing 是页面/设置面板提交的完整状态；wear/remove 保留 Agent 工具的增量语义。
        if (Array.isArray(args.wearing)) {
          this.settings.outfit = [...new Set(args.wearing.map(String))]
        } else {
          const wear = Array.isArray(args.wear) ? args.wear : []
          const remove = Array.isArray(args.remove) ? args.remove : []
          const outfit = new Set(this.settings.outfit)
          for (const item of remove) outfit.delete(item)
          for (const item of wear) outfit.add(item)
          this.settings.outfit = [...outfit]
        }
        this.#saveSettings()
        this.syncTemporaryOutfit()
        this.emit('resize', {
          shape: this.settings.shape,
          scale: this.settings.scale,
          wearing: [...this.settings.outfit],
        })
        return text({ ok: true, wearing: this.settings.outfit })
      }
      case 'set_activity': {
        const kind = String(args.kind ?? '').trim().slice(0, 40) || 'activity'
        if (args.active) this.activities.add(kind)
        else this.activities.delete(kind)
        this.syncTemporaryOutfit()
        this.interruptIdle()
        const glasses = [...this.settings.outfit, ...this.temporaryOutfit].some((item) => item === '黑框眼镜' || item === '单片眼镜')
        return text({ ok: true, activity: this.activities.size, glasses })
      }
      case 'focus': {
        if (args.action === 'start') {
          this.focus = { phase: 'work', startedAt: Date.now(), endsAt: Date.now() + 25 * 60 * 1000 }
          this.bubble('开始专注，25 分钟。')
          this.setMood('think')
          return text({ ok: true, phase: 'work', minutes: 25 })
        }
        this.focus = { phase: 'none', startedAt: 0, endsAt: 0 }
        this.bubble('专注结束，休息一下。')
        return text({ ok: true, phase: 'none' })
      }
      case 'remember': {
        if (typeof args.content !== 'string' || !args.content.trim()) return fail('remember.content 不能为空')
        const slot = typeof args.slot === 'string' && args.slot.trim() ? args.slot.trim() : null
        if (slot) {
          const existing = this.memory.items.find((item) => item.slot === slot && !item.forgottenAt)
          if (existing) existing.supersededAt = Date.now()
        }
        const item = {
          id: `m${this.nextId++}`,
          content: args.content.trim().slice(0, 80),
          category: args.category ?? '事实',
          date: args.date ?? null,
          slot,
          importance: Number(args.importance) || 2,
          source: args.source ?? 'said',
          createdAt: Date.now(),
        }
        this.memory.items.push(item)
        this.#saveMemory()
        return text({ ok: true, id: item.id })
      }
      case 'recall': {
        const query = String(args.query ?? '').trim().toLowerCase()
        const archive = args.archive === true
        const limit = Math.min(10, Math.max(1, Number(args.limit) || 5))
        const hits = this.memory.items
          .filter((item) => !item.forgottenAt || archive)
          .filter((item) => (archive ? true : !item.supersededAt))
          .filter((item) => !query || item.content.toLowerCase().includes(query) || String(item.slot ?? '').toLowerCase().includes(query))
          .slice(-limit)
        // 查记忆说明用户在聊自己 → 涨一点羁绊
        this.affection.score = Math.min(200, this.affection.score + 1)
        this.affection.level = Math.min(4, Math.floor(this.affection.score / 40))
        this.#saveAffection()
        return text({ ok: true, items: hits.map((item) => ({ id: item.id, content: item.content, category: item.category, date: item.date, slot: item.slot })) })
      }
      case 'forget': {
        const item = this.memory.items.find((entry) => entry.id === args.id)
        if (!item) return fail(`没有这条记忆：${args.id}`)
        if (typeof args.content === 'string' && args.content.trim()) {
          item.content = args.content.trim().slice(0, 80)
          item.source = args.source ?? item.source
          item.updatedAt = Date.now()
        } else {
          item.forgottenAt = Date.now()
        }
        if (args.source === 'said') item.source = 'said'
        this.#saveMemory()
        return text({ ok: true, id: item.id, forgotten: !!item.forgottenAt })
      }
      case 'update_settings': {
        const allowed = new Set(Object.keys(DEFAULT_SETTINGS))
        const changed = {}
        for (const [key, value] of Object.entries(args ?? {})) {
          if (!allowed.has(key)) continue
          if (key === 'shape' && !SHAPES[value]) continue
          if (key === 'scale') {
            const scale = Number(value)
            if (!Number.isFinite(scale) || scale < 0.5 || scale > 2) continue
            this.settings.scale = scale
            changed.scale = scale
            continue
          }
          if (key === 'bubble_seconds') {
            const seconds = Number(value)
            if (!Number.isFinite(seconds) || seconds < -1 || seconds > 180) continue
            this.settings.bubble_seconds = seconds
            changed.bubble_seconds = seconds
            continue
          }
          this.settings[key] = value
          changed[key] = value
        }
        if (changed.idle_seconds !== undefined) this.performance.deferIdle()
        if (changed.outfit) this.syncTemporaryOutfit()
        if (['outfit', 'shape', 'scale', 'fps', 'follow_mouse', 'tex_scale', 'bubble_seconds', 'bubble_scale'].some((key) => Object.hasOwn(changed, key))) this.emit('resize', {
          shape: this.settings.shape,
          scale: this.settings.scale,
          wearing: [...this.settings.outfit],
        })
        this.#saveSettings()
        return text({ ok: true, changed, settings: this.settings })
      }
      case 'recent_events': {
        const after = Number(args.after) || 0
        return text({ events: this.recent.filter((event) => event.seq > after) })
      }
      case 'coax': {
        const stage = Number(args.stage) || 0
        if (stage === 5 || stage === 6) {
          const scene = stage === 6 ? this.performance.playSkit(String(args.text ?? '').trim()) : { name: '待机小动作', started: this.performance.playIdleDemo() }
          if (!scene) return fail('找不到这个小剧场')
          this.wake()
          const ok = await scene.started
          return text({ ok, stage, demo: scene.name })
        }
        const moods = { 1: 'happy', 2: 'think', 3: 'sad', 4: 'sad' }
        const lines = {
          1: '该睡啦，早点休息。',
          2: '真的该睡了。',
          3: '时间到了哦。',
          4: '现在，立刻，去睡觉。',
        }
        if (stage === 0) return text({ ok: true, stage: 0, note: 'web 模式下没有「摆到屏幕正中」的演示，位置由窗口管理' })
        const line = lines[stage] ?? '嗯。'
        this.bubble(line)
        this.setMood(moods[stage] ?? 'idle')
        return text({ ok: true, stage, said: line })
      }
      case 'look_in_mirror':
        return fail('web 模式没有离屏渲染，照不了镜子。想看画面请用原生模式（有 l2d-render.exe 时）。')
      case 'look_back':
        return fail('web 模式没有帧录制，回看不了。原生模式下才会自动拍。')
      default:
        return fail(`web 模式不支持工具 ${name}`)
    }
  }

  /** 诊断信息。 */
  stats() {
    return {
      mode: 'web',
      dir: this.dir,
      wearing: this.settings.outfit,
      memory: this.memory.items.length,
      affection: this.affection.score,
      recent: this.recent.length,
      mood: this.mood,
      quit: this.quit,
    }
  }

  /** 收尾。 */
  dispose() {
    this.performance.setEnabled(false)
    this.performance.stop()
    if (this.moodTimer) clearTimeout(this.moodTimer)
    this.moodTimer = null
    this.removeAllListeners()
  }
}
