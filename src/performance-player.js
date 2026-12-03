import { BUILTIN_SKITS, IDLE_ACTIONS, parsePerformance, resolveCue } from './action-cues.js'

function wait(ms, signal) {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    timer.unref?.()
    signal.addEventListener('abort', finish, { once: true })
  })
}

const idleProps = {
  思考: [0.4, '单片眼镜'], 张望: [0.25, '单片眼镜'], 得意: [0.35, '兔牙'],
  叹气: [0.2, '钢盆'], 哼歌: [0.15, '兔牙'], 发呆: [0.2, '黑框眼镜'],
}

function pick(items, previous, random) {
  const alternatives = items.filter(({ name }) => name !== previous)
  const choices = alternatives.length ? alternatives : items
  return choices[Math.floor(random() * choices.length)]
}

/** The Host owns the timeline so native frames, canvas reactions and captions advance together. */
export class PerformancePlayer {
  constructor({ send, setTemporaryOutfit, canAutoplay, idleSeconds, log, random = Math.random }) {
    this.send = send
    this.setTemporaryOutfit = setTemporaryOutfit
    this.canAutoplay = canAutoplay
    this.idleSeconds = idleSeconds
    this.log = log
    this.random = random
    this.enabled = false
    this.queue = []
    this.active = null
    this.line = null
    this.idleTimer = null
    this.caption = null
    this.nextId = 1
    this.lastIdle = ''
    this.groups = new Map()
    this.props = new Set()
  }

  get activeSpeech() {
    return Boolean(this.active && !this.active.background)
  }

  setEnabled(value) {
    if (this.enabled === value) return
    this.enabled = value
    if (value) this.deferIdle()
    else {
      this.stop()
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  deferIdle() {
    clearTimeout(this.idleTimer)
    if (!this.enabled) return
    const seconds = Math.max(15, Math.min(600, Number(this.idleSeconds()) || 300))
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.active || this.queue.length || this.caption !== null || !this.canAutoplay()) {
        this.deferIdle()
        return
      }
      const choices = this.random() < 0.35 ? BUILTIN_SKITS : IDLE_ACTIONS
      const scene = pick(choices, this.lastIdle, this.random)
      if (!scene) { this.deferIdle(); return }
      this.lastIdle = scene.name
      const [chance, prop] = idleProps[scene.name] ?? []
      const props = scene.props ?? (prop && this.random() < chance ? [prop] : [])
      const parsed = parsePerformance(scene.lines.join('\n'))
      if (scene.durationMs && parsed.lines.length) parsed.lines[0].minimumMs = scene.durationMs
      void this.play(parsed, { background: true, props })
    }, seconds * 1000)
    this.idleTimer.unref?.()
  }

  play(parsed, { seconds = 0, background = false, short = false, props = [] } = {}) {
    if (!parsed.lines.length) return Promise.resolve(false)
    return new Promise((started) => {
      const job = { lines: parsed.lines, seconds, background, short, props, started, controller: new AbortController() }
      this.queue.push(job)
      if (!background) this.interruptIdle()
      this.#drain()
    })
  }

  playSkit(name) {
    const scene = name ? BUILTIN_SKITS.find((item) => item.name === name) : pick(BUILTIN_SKITS, this.lastIdle, this.random)
    if (!scene) return null
    this.lastIdle = scene.name
    return { name: scene.name, started: this.play(parsePerformance(scene.lines.join('\n')), { short: true, props: scene.props }) }
  }

  playIdleDemo() {
    const lines = IDLE_ACTIONS.flatMap((scene) => {
      const { lines } = parsePerformance(scene.lines.join('\n'))
      return lines.map((line) => ({ ...line, minimumMs: scene.durationMs, resetAfter: true }))
    })
    return this.play({ lines }, { short: true })
  }

  interruptIdle() {
    if (this.active?.background) {
      this.active.controller.abort()
      this.clearCaption()
    }
  }

  stop() {
    for (const job of this.queue.splice(0)) job.started(false)
    this.active?.controller.abort()
    this.clearCaption()
  }

  clearCaption() {
    if (this.caption === null) return
    const id = this.caption
    this.caption = null
    this.send({ type: 'bubble-clear', performanceId: id })
  }

  dismiss(id) {
    if (id !== this.caption || !Number.isInteger(id)) return false
    this.clearCaption()
    if (this.line?.id === id) this.line.controller.abort()
    return true
  }

  #drain() {
    if (this.active) return
    const job = this.queue.shift()
    if (!job) { this.deferIdle(); return }
    this.active = job
    void this.#run(job).catch((error) => {
      this.log?.warn?.('演出中止', error?.message ?? String(error))
      this.clearCaption()
    }).finally(() => {
      this.active = null
      this.#drain()
    })
  }

  #sendCommands(commands) {
    if (commands?.length) this.send({ type: 'render-commands', commands })
  }

  #release(group) {
    const previous = this.groups.get(group)
    if (!previous) return
    this.#sendCommands([...(previous.cleanup ?? []), ...(previous.release ? [previous.release] : [])])
    this.groups.delete(group)
  }

  #resetCues() {
    this.#sendCommands(['animstop', 'mouth 0'])
    for (const group of this.groups.keys()) this.#release(group)
    this.send({ type: 'action', reset: true })
  }

  #cue(action, spokenSeconds) {
    const cue = resolveCue(action, spokenSeconds)
    if (cue.reset) { this.#resetCues(); return 0 }
    for (const group of cue.clearGroups ?? []) this.#release(group)
    if (cue.prop) {
      if (cue.removeProp) this.props.delete(cue.prop)
      else this.props.add(cue.prop)
      this.setTemporaryOutfit([...this.props])
    }
    if (cue.group) {
      this.#release(cue.group)
      this.groups.set(cue.group, cue)
    }
    this.#sendCommands(cue.commands)
    if (cue.mood || cue.vector || cue.clearGroups?.length) {
      this.send({ type: 'action', mood: cue.mood, vector: cue.vector, group: cue.group, clearGroups: cue.clearGroups, durationMs: cue.durationMs })
    }
    return cue.durationMs || 0
  }

  async #run(job) {
    const { signal } = job.controller
    this.props = new Set(job.props)
    this.setTemporaryOutfit([...this.props])
    try {
      for (const line of job.lines) {
        if (signal.aborted) break
        await this.#runLine(job, line)
        if (line.resetAfter) this.#resetCues()
      }
    } finally {
      this.#resetCues()
      this.props.clear()
      this.setTemporaryOutfit([])
      job.started(false)
    }
  }

  async #runLine(job, line) {
    const { text, cues } = line
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, job.controller.signal])
    const at = Date.now()
    const characters = Array.from(text).length
    const revealMs = text ? Math.min(30000, Math.max(140, characters * 95)) : 0
    const id = text ? this.nextId++ : null
    const short = job.background || job.short
    const holdMs = short ? 1000 : job.seconds === -1 ? null : job.seconds > 0 ? job.seconds * 1000 : Math.min(20000, Math.max(5000, Math.round(text.length / 6 + 4) * 1000))
    this.line = { id, controller }
    let mouthTimer = null
    if (id !== null) {
      this.caption = id
      this.send({ type: 'bubble', text, performanceId: id, revealMs, holdMs, at })
      let open = true
      this.#sendCommands(['mouth 0.28'])
      mouthTimer = setInterval(() => {
        if (signal.aborted || Date.now() >= at + revealMs) return
        open = !open
        this.#sendCommands([open ? 'mouth 0.48' : 'mouth 0.16'])
      }, 105)
      mouthTimer.unref?.()
    }
    job.started(true)
    let lastCueEnd = at
    try {
      for (let i = 0; i < cues.length; i += 1) {
        const cue = cues[i]
        const offset = Math.round(revealMs * Array.from(text.slice(0, cue.offset)).length / Math.max(1, characters))
        await wait(at + offset - Date.now(), signal)
        if (signal.aborted) return
        const next = cues[i + 1]?.offset ?? text.length
        const spokenSeconds = (next - cue.offset) * 0.095
        const duration = Math.max(0, ...cue.actions.map((action) => this.#cue(action, spokenSeconds)))
        lastCueEnd = Math.max(lastCueEnd, Date.now() + duration)
      }
      await wait(at + revealMs - Date.now(), signal)
      clearInterval(mouthTimer)
      if (text) this.#sendCommands(['mouth 0'])
      const end = Math.max(lastCueEnd, at + (line.minimumMs ?? 0), at + revealMs + (text ? holdMs ?? 500 : 0))
      await wait(end - Date.now(), signal)
    } finally {
      clearInterval(mouthTimer)
      if (id !== null && signal.aborted) this.#sendCommands(['mouth 0'])
      if (id !== null && this.caption === id && (signal.aborted || holdMs !== null)) this.clearCaption()
      this.line = null
    }
  }
}
