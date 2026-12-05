/** DeepFish transparent character, input, and speech surface. */
import { chooseBubblePlacement, clampPopupPosition } from './layout.js'

(() => {
  'use strict'

  const ALPHA_THRESHOLD = 16
  const HOVER_MS = 10000
  const EVENT_POLL_MS = 110
  const EVENT_RETRY_MS = 500

  const pageParams = new URLSearchParams(location.search)
  const ticket = pageParams.get('ticket') || ''
  const hasDesktopApi = typeof window.petAPI !== 'undefined'
  const requestedSurface = pageParams.get('surface')
  const surface = hasDesktopApi ? 'desktop' : requestedSurface === 'dsh' ? 'dsh-page' : 'browser'
  const dshProxy = surface === 'dsh-page' && location.pathname.startsWith('/deepfish/view/')
  const fixedViewport = surface === 'dsh-page' && pageParams.get('fixedViewport') === '1'
  const embeddedBelow = dshProxy && pageParams.get('layer') === 'below'
  const requestedHeadroom = pageParams.get('headroom')
  const headroom = requestedHeadroom && Number.isFinite(Number(requestedHeadroom))
    ? Math.min(148, Math.max(32, Number(requestedHeadroom)))
    : 96

  function pageEndpoint(path, params) {
    const query = new URLSearchParams(params)
    if (ticket) query.set('ticket', ticket)
    return `${dshProxy ? './' : '/'}${path}${query.size ? `?${query}` : ''}`
  }

  function postToDsh(type, coords) {
    if (surface === 'dsh-page' && window.parent !== window) {
      window.parent.postMessage({ type: `deepfish:${type}`, ...coords }, location.origin)
    }
  }

  const canvas = document.getElementById('stage')
  let modelCanvas = document.getElementById('model-stage')
  const bubble = document.getElementById('bubble')
  const bubbleText = document.getElementById('bubble-text')
  const bubbleRevealed = document.createTextNode('')
  document.getElementById('bubble-revealed').append(bubbleRevealed)
  const bubbleUnrevealed = document.getElementById('bubble-unrevealed')
  const bubbleClose = document.getElementById('bubble-close')
  const bubbleAnnouncement = document.getElementById('bubble-announcement')
  const notice = document.getElementById('notice')
  const noticeBody = document.getElementById('notice-body')
  const noticeHint = document.getElementById('notice-hint')

  const state = {
    config: {},
    /** 在普通浏览器里打开（没有 Electron、没有 petAPI） */
    browser: !hasDesktopApi,
    surface,
    desktopLayout: null,
    character: null,
    firstFrameSent: false,
    smoke: false,
    interactive: false,
    visible: true,
    dragging: false,
    hoverSince: 0,
    hoverSent: false,
    eventSince: 0,
    bubbleQueue: [],
    bubbleTimer: null,
    bubbleFrame: 0,
    bubbleCurrent: null,
    lastPointer: null,
    errors: 0,
  }

  /** 打日志到主进程（排障时看 deepfish.log）。 */
  function log(level, ...args) {
    try {
      window.petAPI?.log(level, args.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(' '))
    } catch { /* ignore */ }
  }

  let modelLoad = null
  let modelKey = null
  let modelInfoRequest = 0
  let retryAt = 0
  let modelRenderer = null
  const pendingActions = []

  function characterReady(character) {
    state.character = character
    const talking = (state.bubbleCurrent?.speakingUntil ?? 0) - performance.now()
    if (talking > 0) character.setSaying(talking / 1000)
    for (const event of pendingActions.splice(0)) handleUiEvent(event)
    if (state.firstFrameSent) return
    state.firstFrameSent = true
    postToDsh('ready')
    try { window.petAPI?.firstFrame({ width: window.innerWidth, height: window.innerHeight }) } catch { /* window is closing */ }
  }

  function configureCharacter(character) {
    if (character.applyVisualState) {
      character.applyVisualState({ ...state.config, wearing: state.config.outfit, hidden: !state.visible })
      return
    }
    character.setShape(state.config.shape ?? 'small', state.config.scale ?? 1)
    character.setOutfit(state.config.outfit ?? [], state.config.temporary_outfit ?? [])
    character.setHidden(!state.visible)
  }

  function releaseModelRenderer() {
    if (!modelRenderer) return
    modelRenderer.dispose()
    modelRenderer = null
    state.character = null
    document.body.classList.remove('model-active')
  }

  function showVectorFallback() {
    releaseModelRenderer()
    if (!state.character) startWebCharacter()
  }

  async function refreshLive2D() {
    if (!modelCanvas) { showVectorFallback(); return }
    const request = ++modelInfoRequest
    let candidate, character, canvasForModel, deadline
    try {
      const response = await fetch(pageEndpoint('pet/model/info'), { signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw new Error(`Model information HTTP ${response.status}`)
      const info = await response.json()
      if (state.disposed || request !== modelInfoRequest) return
      const key = JSON.stringify([info.revision, info.available, info.runtimeAvailable, info.manifest])
      if (key === modelLoad?.key) return
      modelLoad?.controller.abort()
      modelLoad = null
      if (key === modelKey) return
      if (!info.available || !info.runtimeAvailable) {
        modelKey = key
        showVectorFallback()
        return
      }
      if (retryAt > Date.now()) return
      const controller = new AbortController()
      candidate = modelLoad = { key, controller }
      const { signal } = controller
      deadline = setTimeout(() => controller.abort(new DOMException('Live2D startup timed out', 'TimeoutError')), 25000)
      canvasForModel = modelCanvas.cloneNode(false)
      canvasForModel.removeAttribute('id')
      canvasForModel.classList.add('model-stage')
      modelCanvas.after(canvasForModel)
      const { createMochiCharacter } = await import('./mochi-character.js')
      signal.throwIfAborted()
      const path = info.manifest.split('/').map(encodeURIComponent).join('/')
      character = await createMochiCharacter(canvasForModel, {
        modelUrl: pageEndpoint(`pet/model/${path}`, { revision: info.revision }),
        supplemental: { expressions: info.expressions, motions: info.motions, tracker: info.tracker },
        textureScale: state.config.tex_scale,
        signal,
        onError(error) {
          if (modelRenderer !== character) return
          log('warn', 'Live2D 绘制失败', error?.message)
          modelKey = null
          retryAt = Date.now() + 15000
          showVectorFallback()
          showNotice('Live2D 无法绘制', '已恢复简化角色。请检查 WebGL 和模型文件。')
        },
      })
      signal.throwIfAborted()
      configureCharacter(character)
      character.start()
      state.character?.stop()
      releaseModelRenderer()
      modelCanvas.remove()
      modelCanvas = canvasForModel
      modelCanvas.id = 'model-stage'
      modelRenderer = character
      modelKey = key
      modelLoad = null
      retryAt = 0
      document.body.classList.add('model-active')
      characterReady(character)
      hideNotice()
      log('info', 'mochi2d-character-started', info.name)
    } catch (error) {
      if (state.disposed || (candidate ? modelLoad !== candidate : request !== modelInfoRequest || state.character || modelLoad)) return
      if (candidate) retryAt = Date.now() + 15000
      log('warn', 'Live2D 加载失败', error?.message)
      if (!state.character) showVectorFallback()
      if (!modelRenderer) showNotice('Live2D 加载失败', '已恢复简化角色。请检查模型文件及 WebGL 2 支持。')
    } finally {
      clearTimeout(deadline)
      if (candidate && modelLoad === candidate) modelLoad = null
      if (canvasForModel && canvasForModel !== modelCanvas) {
        character?.dispose()
        canvasForModel.remove()
      }
    }
  }

  /** 建 web 模式的内置角色（纯矢量，不需要任何外部资源）。 */
  function startWebCharacter() {
    if (!window.DeepFishWebCharacter) {
      showNotice('页面缺少内置角色脚本', 'web-character.js 没加载成功：检查插件目录 ui/ 是否完整。')
      return null
    }
    const character = window.DeepFishWebCharacter.createWebCharacter(canvas)
    configureCharacter(character)
    character.start()
    characterReady(character)
    hideNotice()
    log('info', 'web-character-started', { width: window.innerWidth, height: window.innerHeight })
    return character
  }


  // —— 气泡 ——
  /** 把〔动作〕去掉，只留台词。 */
  function plainText(text) {
    return String(text || '').replace(/〔[^〕]*〕/g, '').replace(/\r/g, '').trim()
  }

  /** 按字数算停留秒数（和原项目 5–20 秒的行为一致）。 */
  function secondsFor(text) {
    const configured = Number(state.config.bubble_seconds ?? 0)
    if (configured === -1) return 0 // 一直留着，等下一句
    if (configured > 0) return configured
    const chars = plainText(text).length
    return Math.min(20, Math.max(5, Math.round(chars / 6) + 4))
  }

  const MAX_TIMER_MS = 2_147_483_647
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  let bubbleRevision = 0

  function bubbleDuration(value) {
    return Number.isFinite(value) ? Math.max(0, Math.min(MAX_TIMER_MS, value)) : 0
  }

  function stopBubbleTimers() {
    clearTimeout(state.bubbleTimer)
    cancelAnimationFrame(state.bubbleFrame)
    state.bubbleTimer = null
    state.bubbleFrame = 0
  }

  function showBubbleNow({ text, performanceId, revealMs = 0, holdMs, elapsed = 0 }) {
    stopBubbleTimers()
    const startsAt = performance.now() - elapsed
    const talkingMs = performanceId ? Math.max(0, revealMs - elapsed) : 2600
    const item = { performanceId, holdMs, speakingUntil: performance.now() + talkingMs, revision: ++bubbleRevision }
    state.bubbleCurrent = item
    bubbleRevealed.data = revealMs ? '' : text
    bubbleUnrevealed.textContent = revealMs ? text : ''
    bubbleText.scrollTop = 0
    bubbleAnnouncement.textContent = text
    bubble.inert = !state.visible
    bubble.classList.remove('hidden')
    layoutBubble()

    state.character?.setSaying(talkingMs / 1000)
    if (revealMs) {
      // Host cues use code-point offsets. Reveal each whole grapheme when that offset is reached.
      let totalPoints = 0
      const characters = Array.from(graphemes.segment(text), ({ segment }) => {
        const offset = totalPoints
        totalPoints += Array.from(segment).length
        return { segment, offset }
      })
      let shown = 0
      const reveal = (now) => {
        if (state.bubbleCurrent !== item) return
        const progress = Math.min(1, Math.max(0, (now - startsAt) / revealMs))
        const offset = totalPoints * progress
        let nextText = ''
        while (shown < characters.length && characters[shown].offset <= offset) {
          nextText += characters[shown].segment
          shown += 1
        }
        if (nextText) {
          bubbleRevealed.appendData(nextText)
          bubbleUnrevealed.textContent = text.slice(bubbleRevealed.length)
        }
        state.bubbleFrame = shown < characters.length ? window.requestAnimationFrame(reveal) : 0
      }
      reveal(performance.now())
    }
    if (holdMs !== null) {
      const end = startsAt + revealMs + holdMs
      const expire = () => {
        if (state.bubbleCurrent !== item) return
        const remaining = end - performance.now()
        if (remaining <= 0) finishBubble()
        else state.bubbleTimer = setTimeout(expire, Math.min(MAX_TIMER_MS, Math.ceil(remaining)))
      }
      expire()
    }
  }

  function finishBubble({ dismiss = false } = {}) {
    const item = state.bubbleCurrent
    if (!item) return
    stopBubbleTimers()
    state.bubbleCurrent = null
    state.character?.setSaying(0)
    if (dismiss && item.performanceId) sendInput({ action: 'dismiss-bubble', performanceId: item.performanceId })
    if (nextBubble()) return
    bubbleAnnouncement.textContent = ''
    bubble.inert = true
    bubble.classList.add('hidden')
    layoutBubble()
  }

  function showPerformanceBubble(event) {
    const text = typeof event.text === 'string' ? event.text : ''
    if (!text.trim()) return
    const revealMs = bubbleDuration(event.revealMs)
    const holdMs = event.holdMs === null ? null : bubbleDuration(event.holdMs)
    const elapsed = Number.isFinite(event.at) ? Math.max(0, Date.now() - event.at) : 0
    if (holdMs !== null && elapsed >= revealMs + holdMs) {
      if (state.bubbleCurrent?.performanceId) finishBubble()
      return
    }
    showBubbleNow({ text, performanceId: event.performanceId, revealMs, holdMs, elapsed })
  }

  /** 队列里的下一条。 */
  function nextBubble() {
    const item = state.bubbleQueue.shift()
    if (!item) return false
    showBubbleNow(item)
    return true
  }

  /** 旧版气泡按行排队。持久气泡可显式关闭，也可在下一次说话时替换。 */
  function enqueueBubble(text, seconds) {
    const lines = String(text || '')
      .split(/\n+/)
      .map(plainText)
      .filter(Boolean)
    if (!lines.length) return
    for (const line of lines) {
      const sec = typeof seconds === 'number' && seconds > 0
        ? seconds
        : seconds === -1 ? 0 : secondsFor(line)
      const holdMs = sec === 0 ? null : Math.max(1200, bubbleDuration(sec * 1000))
      state.bubbleQueue.push({ text: line, holdMs })
    }
    const current = state.bubbleCurrent
    if (!current || (!current.performanceId && current.holdMs === null)) nextBubble()
  }

  let requestedBubbleSpace = null
  function reserveBubbleSpace(height) {
    const layout = state.desktopLayout
    if (!layout || state.dragging || state.resizing) return
    const requested = Math.min(layout.maxTop, Math.max(layout.minTop, Math.ceil(height / 4) * 4))
    if (requested === requestedBubbleSpace) return
    requestedBubbleSpace = requested
    window.petAPI.reserveBubbleSpace(requested).then((top) => {
      if (!Number.isFinite(top) || top === layout.top) return
      layout.top = top
      document.body.style.setProperty('--desktop-top', `${top}px`)
      layoutBubble()
    }).catch(() => { requestedBubbleSpace = null })
  }

  let publishedBubbleTarget = null
  function refreshBubbleHit() {
    if (dshProxy) {
      const item = state.visible && state.bubbleCurrent
      const rect = item && embeddedBelow ? bubbleClose.getBoundingClientRect() : null
      const target = item ? { revision: item.revision, ...(rect && { x: rect.left, y: rect.top, width: rect.width, height: rect.height }) } : null
      const serialized = JSON.stringify(target)
      if (serialized !== publishedBubbleTarget) {
        publishedBubbleTarget = serialized
        postToDsh('bubble-target', { target })
      }
    }
    if (!state.browser && state.lastPointer) {
      const { x, y } = state.lastPointer
      refreshPointerHit(x, y)
    }
  }

  function layoutBubble() {
    if (bubble.classList.contains('hidden')) {
      reserveBubbleSpace(0)
      refreshBubbleHit()
      return
    }
    const scale = Math.min(2, Math.max(0.5, Number(state.config.bubble_scale ?? state.config.bubbleScale ?? 1)))
    bubble.style.fontSize = `${Math.round(15 * scale)}px`
    bubble.style.maxWidth = `${Math.max(1, Math.min(window.innerWidth - 16, 460 * scale))}px`
    bubble.classList.toggle('scrollable', bubbleText.scrollHeight > bubbleText.clientHeight)

    if (state.desktopLayout || dshProxy || fixedViewport) {
      reserveBubbleSpace(bubbleText.scrollHeight + 36)
      const stage = canvas.getBoundingClientRect()
      const center = stage.left + stage.width / 2
      const width = bubble.offsetWidth
      const height = bubble.offsetHeight
      const position = clampPopupPosition(center - width / 2, stage.top - height - 12, width, height,
        window.innerWidth, stage.top - 4, 8)
      bubble.style.left = `${position.left}px`
      bubble.style.top = `${position.top}px`
      bubble.style.setProperty('--bubble-tail-x', `${Math.min(width - 14, Math.max(14, center - position.left))}px`)
      bubble.dataset.tail = 'bottom'
      refreshBubbleHit()
      return
    }

    const avoidRects = []
    if (panelEl && !panelEl.classList.contains('hidden')) avoidRects.push(panelEl.getBoundingClientRect())
    const placement = chooseBubblePlacement({
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      bubbleWidth: bubble.offsetWidth,
      bubbleHeight: bubble.offsetHeight,
      canvasRect: canvas.getBoundingClientRect(),
      avoidRects,
    })
    bubble.style.left = `${placement.left}px`
    bubble.style.top = `${placement.top}px`
    bubble.dataset.tail = placement.tail
    refreshBubbleHit()
  }

  // —— 诊断卡片 ——
  // 没有显式 surface 的页面来自 Electron 握手，预期有 preload。
  if (!hasDesktopApi && !requestedSurface && /^https?:/.test(location.protocol)) {
    try {
      showNotice('交互不可用', 'preload 没有注入 petAPI：拖动/缩放/点击都会失效，请把这条提示告诉开发者。')
    } catch { /* ignore */ }
  }

  function showNotice(title, hint) {
    noticeBody.textContent = title
    noticeHint.textContent = hint || ''
    notice.classList.remove('hidden')
  }

  function hideNotice() {
    notice.classList.add('hidden')
  }

  // —— 交互 ——
  /** 设置面板、缩放柄等 UI 区域不得触发角色拖动或 Alpha 穿透。 */
  function isUiInteractiveTarget(target) {
    return target instanceof Element && (!!target.closest('#panel, #grip') ||
      (!embeddedBelow && !!target.closest('.bubble:not(.hidden)')))
  }

  // 穿透模式转发的鼠标移动可能没有正确的 DOM target，直接测量可交互区域。
  function nearPoint(element, x, y) {
    if (!element) return false
    const rect = element.getBoundingClientRect()
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
  }

  function overBubble(x, y) {
    return !embeddedBelow && state.visible && state.bubbleCurrent && nearPoint(bubble, x, y)
  }

  function alphaAt(clientX, clientY) {
    if (!state.visible) return 0
    const rect = canvas.getBoundingClientRect()
    const x = clientX - rect.left
    const y = clientY - rect.top
    if (modelRenderer) return modelRenderer.alphaAt(x, y)
    return state.character?.hitTest(x, y) ? 255 : 0
  }

  /** 命中区域名（和原项目 recent_events 的 zone 对齐）。 */
  function zoneAt(clientY, clientX) {
    const rect = canvas.getBoundingClientRect()
    const ratio = rect.height ? (clientY - rect.top) / rect.height : 0.5
    // 尾巴在下方两侧：偏左/偏右且靠下
    const sideRatio = rect.width ? Math.abs((clientX - rect.left) / rect.width - 0.5) : 0
    if (ratio > 0.62 && sideRatio > 0.28) return 'tail'
    if (ratio < 0.32) return 'head'
    if (ratio < 0.45) return 'face'
    if (ratio < 0.8) return 'body'
    return 'skirt'
  }

  /** 归一化坐标。 */
  function normalized(clientX, clientY) {
    const rect = canvas.getBoundingClientRect()
    return {
      x: rect.width ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0,
      y: rect.height ? Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)) : 0,
    }
  }

  /** 切换整窗穿透（只在状态变化时调 IPC）。浏览器里没有窗口可切，直接跳过。 */
  // 节流：快速划过角色边缘时不反复切换鼠标穿透（透明窗口会闪）
  let interactiveTimer = null
  let interactiveWanted = null
  async function setInteractive(next) {
    if (state.browser) {
      state.interactive = next
      document.body.style.cursor = next ? 'pointer' : 'default'
      return
    }
    // 进入立刻生效（按住才能拖），离开延迟 200ms（快速划过角色边缘时不闪）
    interactiveWanted = next
    if (interactiveTimer) { clearTimeout(interactiveTimer); interactiveTimer = null }
    if (!next) {
      interactiveTimer = setTimeout(() => {
        interactiveTimer = null
        if (interactiveWanted !== false || state.interactive === false) return
        state.interactive = false
        document.body.style.cursor = 'default'
        window.petAPI?.setInteractive(false)?.catch?.(() => {})
      }, 320)
      return
    }
    if (state.interactive === true) return
    state.interactive = true
    try {
      await window.petAPI?.setInteractive(true)
    } catch { /* ignore */ }
    document.body.style.cursor = 'pointer'
  }

  /** 上报一次交互（浏览器模式带上票据走 HTTP）。 */
  function sendInput(payload) {
    if (state.browser) {
      try {
        fetch(pageEndpoint('pet/input'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => {})
      } catch { /* ignore */ }
      return
    }
    try {
      window.petAPI?.input(payload)
    } catch { /* ignore */ }
  }

  function refreshPointerHit(x, y) {
    const hit = alphaAt(x, y) >= ALPHA_THRESHOLD
    const overUi = nearPoint(gripEl, x, y) || nearPoint(panelEl, x, y) || !!overBubble(x, y)
    if (!state.resizing && !drag && !stroke && !bubblePress?.down) setInteractive(hit || overUi)
    return hit && !overUi
  }

  // 鼠标移动：命中决定是否接鼠标；同时做悬停计时
  window.addEventListener('mousemove', (event) => {
    const { clientX: x, clientY: y } = event
    state.lastPointer = { x, y }
    if (state.resizing) return
    const overCharacter = refreshPointerHit(x, y)
    if (overCharacter) {
      if (!state.hoverSince) state.hoverSince = Date.now()
      if (!state.hoverSent && Date.now() - state.hoverSince > HOVER_MS) {
        state.hoverSent = true
        sendInput({ action: 'hover', zone: zoneAt(event.clientY, event.clientX), ...normalized(event.clientX, event.clientY) })
      }
    } else {
      state.hoverSince = 0
      state.hoverSent = false
    }
  })

  // 左键仅移动窗口，不触碰尺寸；右键按住移动 = 摸头。
  // Electron Main 使用 screen.getCursorScreenPoint()（DIP）计算绝对位移，
  // 避免 DOM screenX 与 Windows DPI 坐标体系混用造成拖动时尺寸/位置漂移。
  const DRAG_THRESHOLD = 6
  let drag = null
  let stroke = null
  let bubblePress = null
  let consumedContextClick = false

  if (dshProxy && window.parent !== window && !embeddedBelow) {
    window.deepfishHitTest = (x, y) => state.visible &&
      (!!(drag || stroke || bubblePress?.down || overBubble(x, y)) || alphaAt(x, y) >= ALPHA_THRESHOLD)
  }
  if (dshProxy && window.parent !== window && embeddedBelow) {
    window.deepfishDismissBubble = (revision) => {
      if (state.visible && state.bubbleCurrent?.revision === revision) finishBubble({ dismiss: true })
    }
  }

  bubble.addEventListener('click', (event) => {
    const press = bubblePress
    bubblePress = null
    if (embeddedBelow || !state.visible || !state.bubbleCurrent) return
    const close = bubbleClose.contains(event.target)
    if (close && event.detail === 0) {
      finishBubble({ dismiss: true })
      return
    }
    if (!press || press.down || press.moved || press.item !== state.bubbleCurrent) return
    if (!close) {
      const selected = window.getSelection()
      if (selected && !selected.isCollapsed && selected.containsNode(bubbleText, true)) return
    }
    finishBubble({ dismiss: true })
  })
  bubbleText.addEventListener('scroll', () => {
    if (bubblePress?.down && bubblePress.scrollTop !== bubbleText.scrollTop) bubblePress.moved = true
  })

  window.addEventListener('pointerdown', (event) => {
    if (event.button === 0) {
      postToDsh('close-menu')
      if (!bubblePress?.down) {
        bubblePress = null
        if (!embeddedBelow && state.visible && state.bubbleCurrent && bubble.contains(event.target)) {
          const rect = bubbleText.getBoundingClientRect()
          const scrollbar = event.target === bubbleText && event.clientX >= rect.left + bubbleText.clientWidth
          bubblePress = { item: state.bubbleCurrent, pointerId: event.pointerId, x: event.clientX, y: event.clientY,
            down: true, moved: scrollbar, scrollTop: bubbleText.scrollTop }
        }
      }
    }
    if (event.button === 2) consumedContextClick = false
    if (drag || stroke || state.resizing) return
    if (isUiInteractiveTarget(event.target)) {
      setInteractive(true)
      return
    }
    const hit = alphaAt(event.clientX, event.clientY) >= ALPHA_THRESHOLD
    if (!hit) {
      setInteractive(false)
      return
    }
    if (event.button !== 0 && event.button !== 2) return

    setInteractive(true)
    canvas.setPointerCapture?.(event.pointerId)
    if (event.button === 0) {
      drag = {
        pointerId: event.pointerId, startX: event.screenX, startY: event.screenY, moved: false,
        touchStartedAt: !state.browser && event.pointerType === 'touch' ? event.timeStamp : null,
      }
      state.dragging = true
      if (!state.browser) void window.petAPI?.beginDrag?.()
      return
    }

    consumedContextClick = true
    const startedAt = Date.now()
    const timer = setTimeout(() => {
      stroke.active = true
      state.character?.poke()
      sendInput({ action: 'stroke', zone: 'head', progress: 0 })
      stroke.timer = setInterval(() => {
        sendInput({ action: 'stroke', zone: 'head', progress: (Date.now() - startedAt) / 1000 })
      }, 400)
    }, 400)
    stroke = { pointerId: event.pointerId, startedAt, timer }
  })

  function movedBubblePress(event) {
    return Math.hypot(event.clientX - bubblePress.x, event.clientY - bubblePress.y) >= DRAG_THRESHOLD
  }

  window.addEventListener('pointermove', (event) => {
    if (modelRenderer) {
      const rect = canvas.getBoundingClientRect()
      modelRenderer.setPointer(event.clientX - rect.left, event.clientY - rect.top)
    }
    if (bubblePress?.down && bubblePress.pointerId === event.pointerId) {
      if (!event.buttons) bubblePress = null
      else if (movedBubblePress(event)) bubblePress.moved = true
    }
    if (drag?.pointerId === event.pointerId) {
      if (!drag.moved) {
        const distance = Math.abs(event.screenX - drag.startX) + Math.abs(event.screenY - drag.startY)
        if (distance >= DRAG_THRESHOLD) {
          drag.moved = true
          postToDsh('drag-start', { x: drag.startX, y: drag.startY })
        }
      }
      if (drag.moved) {
        // 桌面位移由 Main 用 DIP 计算；iframe 的位移由父页面处理。
        if (!state.browser) void window.petAPI?.dragTo?.()
        postToDsh('drag-move', { x: event.screenX, y: event.screenY })
      }
    }
    postToDsh('pointer', { x: event.clientX, y: event.clientY })
  })

  function openPetContextMenu(x, y, touch = false) {
    if (!state.browser) {
      window.petAPI.openContextMenu(touch ? x : undefined, touch ? y : undefined)
        .catch((error) => log('warn', '右键菜单打开失败', error.message))
    } else if (surface === 'dsh-page') {
      postToDsh('menu', { x, y })
    } else {
      placePanelAt(x, y)
    }
  }

  /** 松手或失去捕获时结束拖动或抚摸；轻微位移才视为点击。 */
  function endPointer(event) {
    const released = event.type === 'pointerup'
    if (bubblePress?.pointerId === event.pointerId) {
      if (released) {
        bubblePress.down = false
        bubblePress.moved ||= movedBubblePress(event) || bubblePress.scrollTop !== bubbleText.scrollTop
      } else {
        bubblePress = null
      }
    }
    if (stroke?.pointerId === event.pointerId) {
      const finished = stroke
      stroke = null
      clearInterval(finished.timer)
      if (finished.active) {
        sendInput({ action: 'stroke', zone: 'head', progress: (Date.now() - finished.startedAt) / 1000, done: true })
      } else if (released && event.button === 2 && state.visible) {
        openPetContextMenu(event.clientX, event.clientY)
      }
    }
    if (drag?.pointerId !== event.pointerId) return
    const finished = drag
    drag = null
    state.dragging = false
    if (!state.browser) {
      window.petAPI?.endDrag?.().then(() => {
        requestedBubbleSpace = null
        layoutBubble()
      }).catch(() => {})
    }
    if (finished.moved) postToDsh('drag-end', { x: event.screenX, y: event.screenY })
    if (released && event.button === 0 && !finished.moved) {
      if (state.visible && finished.touchStartedAt !== null && event.timeStamp - finished.touchStartedAt >= 500) {
        openPetContextMenu(event.clientX, event.clientY, true)
      } else {
        sendInput({ action: 'tap', zone: zoneAt(event.clientY, event.clientX), ...normalized(event.clientX, event.clientY) })
      }
    }
  }

  window.addEventListener('pointerup', endPointer)
  window.addEventListener('pointercancel', endPointer)
  canvas.addEventListener('lostpointercapture', endPointer)
  window.addEventListener('mouseleave', (event) => {
    state.lastPointer = null
    if (!event.buttons) bubblePress = null
    if (!drag && !stroke && !state.resizing && !bubblePress?.down) setInteractive(false)
    if (!drag && !stroke) sendInput({ action: 'leave' })
  })
  window.addEventListener('contextmenu', (event) => {
    if (!state.browser || (event.button === 2 && consumedContextClick) ||
      alphaAt(event.clientX, event.clientY) >= ALPHA_THRESHOLD || panelEl?.contains(event.target)) event.preventDefault()
  })
  let lastWheelAt = 0
  window.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && overBubble(event.clientX, event.clientY) && bubble.classList.contains('scrollable') &&
      nearPoint(bubbleText, event.clientX, event.clientY)) {
      if (bubblePress?.down) bubblePress.moved = true
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bubbleText.clientHeight : 1
      bubbleText.scrollTop += event.deltaY * unit
      return
    }
    // 普通滚轮/触控板滚动绝不改变桌宠尺寸；仅 Ctrl+滚轮作为显式缩放手势。
    if (!event.ctrlKey || state.browser || isUiInteractiveTarget(event.target)) return
    if (!window.petAPI?.resize) return
    event.preventDefault()
    const now = Date.now()
    if (now - lastWheelAt < 90) return
    lastWheelAt = now
    const { width, height } = canvas.getBoundingClientRect()
    const factor = event.deltaY < 0 ? 1.05 : 0.95
    window.petAPI.resize(Math.round(width * factor), Math.round(height * factor)).catch(() => {})
  }, { passive: false })

  // —— F9 调试浮层 ——
  const debugEl = document.getElementById('debug')
  const debugInfo = { x: 0, y: 0, down: 0, move: 0, hit: -1 }
  function renderDebug() {
    if (!debugEl || debugEl.classList.contains('hidden')) return
    debugEl.textContent =
      `api=${window.petAPI ? 1 : 0} surface=${state.surface}\n` +
      `x=${debugInfo.x} y=${debugInfo.y} hit=${debugInfo.hit} int=${state.interactive ? 1 : 0}\n` +
      `move=${debugInfo.move} down=${debugInfo.down}  w=${window.innerWidth} h=${window.innerHeight}  renderer=${modelRenderer ? 'mochi2d' : 'vector'}`
  }
  window.addEventListener('keydown', (event) => {
    if (event.key === 'F9' && debugEl) {
      debugEl.classList.toggle('hidden')
      renderDebug()
    }
  })
  window.addEventListener('mousemove', (event) => {
    debugInfo.x = Math.round(event.clientX)
    debugInfo.y = Math.round(event.clientY)
    debugInfo.move += 1
    debugInfo.hit = alphaAt(event.clientX, event.clientY) >= ALPHA_THRESHOLD ? 1 : 0
    renderDebug()
  }, { passive: true })
  window.addEventListener('pointerdown', (event) => {
    debugInfo.down += 1
    debugInfo.x = Math.round(event.clientX)
    debugInfo.y = Math.round(event.clientY)
    renderDebug()
  }, { passive: true })

  // —— 独立浏览器的右键设置面板 ——
  const panelEl = surface === 'browser' ? document.getElementById('panel') : null
  const wearBox = panelEl?.querySelector('#panel-wear')
  const WEAR_ITEMS = ['长裙', '胸口衣服', '脱鞋', '收起尾巴', '黑框眼镜', '单片眼镜', '钢盆', '兔牙']

  let controlQueue = Promise.resolve()
  function postControl(payload) {
    if (!panelEl) return Promise.resolve(false)
    const send = async () => {
      try {
        const response = await fetch(pageEndpoint('pet/control'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const result = await response.json().catch(() => ({}))
        if (!response.ok || result.ok !== true) throw new Error(result.error || `HTTP ${response.status}`)
        return true
      } catch (error) {
        log('warn', '设置操作失败', error?.message || String(error))
        return false
      }
    }
    const task = controlQueue.then(send, send)
    controlQueue = task.then(() => undefined, () => undefined)
    return task
  }

  function currentWearing() {
    return Array.from(wearBox?.querySelectorAll('input:checked') ?? []).map((input) => input.value)
  }

  function syncPanelFromConfig() {
    const wearing = new Set(state.config.outfit ?? state.config.wearing ?? [])
    wearBox?.querySelectorAll('input[type="checkbox"]').forEach((input) => {
      input.checked = wearing.has(input.value)
    })
    const scale = Number(state.config.scale) || 1
    const scaleLabel = document.getElementById('panel-scale')
    if (scaleLabel) scaleLabel.textContent = `${scale.toFixed(1)}×`
    panelEl?.querySelectorAll('[data-shape]').forEach((button) => {
      const selected = button.dataset.shape === (state.config.shape || 'small')
      button.classList.toggle('active', selected)
      button.setAttribute('aria-pressed', selected ? 'true' : 'false')
    })
  }

  function placePanelAt(x, y) {
    if (!panelEl) return
    panelEl.classList.remove('hidden')
    // 先让浏览器按 max-width/max-height 计算实际尺寸，再用真实矩形定位。
    repositionPanel(x, y)
    syncPanelFromConfig()
    layoutBubble()
  }

  function repositionPanel(x, y) {
    if (!panelEl || panelEl.classList.contains('hidden')) return
    const rect = panelEl.getBoundingClientRect()
    const position = clampPopupPosition(x ?? rect.left, y ?? rect.top, rect.width, rect.height,
      window.innerWidth, window.innerHeight)
    panelEl.style.left = `${position.left}px`
    panelEl.style.top = `${position.top}px`
  }

  function closePanel() {
    if (!panelEl || panelEl.classList.contains('hidden')) return
    panelEl.classList.add('hidden')
    layoutBubble()
  }

  if (wearBox) {
    for (const name of WEAR_ITEMS) {
      const label = document.createElement('label')
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.value = name
      input.addEventListener('change', async () => {
        const previous = [...(state.config.outfit ?? [])]
        const requested = currentWearing()
        // 乐观更新 UI；请求按顺序串行发送，失败时回滚到上次已确认状态。
        state.config.outfit = requested
        const ok = await postControl({ wearing: requested })
        if (!ok) state.config.outfit = previous
        syncPanelFromConfig()
      })
      label.appendChild(input)
      label.appendChild(document.createTextNode(name))
      wearBox.appendChild(label)
    }
  }

  window.addEventListener('pointerdown', (event) => {
    if (!panelEl?.contains(event.target)) closePanel()
  })
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePanel()
  })
  panelEl?.querySelectorAll('[data-shape]').forEach((button) => {
    button.addEventListener('click', async () => {
      const shape = button.dataset.shape
      if (await postControl({ shape })) {
        state.config.shape = shape
        syncPanelFromConfig()
      }
    })
  })
  panelEl?.querySelectorAll('[data-scale]').forEach((button) => {
    button.addEventListener('click', async () => {
      const step = Number(button.dataset.scale) > 0 ? 0.1 : -0.1
      const current = Number(state.config.scale) || 1
      const next = Math.min(2, Math.max(0.5, Math.round((current + step) * 10) / 10))
      if (await postControl({ scale: next })) {
        state.config.scale = next
        syncPanelFromConfig()
      }
    })
  })

  // —— 右下角显式缩放柄；普通拖动角色绝不改变窗口尺寸 ——
  const gripEl = document.getElementById('grip')
  if (gripEl && window.petAPI?.resize) {
    let resizing = null
    let resizeRaf = 0
    let pendingResize = null
    gripEl.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || resizing || drag || stroke) return
      const { width, height } = canvas.getBoundingClientRect()
      if (!width || !height) return
      resizing = { pointerId: event.pointerId, startX: event.screenX, startY: event.screenY, width, height }
      state.resizing = true
      document.body.classList.add('grip-drag')
      gripEl.setPointerCapture?.(event.pointerId)
      setInteractive(true)
      event.preventDefault()
      event.stopPropagation()
    })
    window.addEventListener('pointermove', (event) => {
      document.body.classList.toggle('grip-hover', event.target === gripEl)
      if (resizing?.pointerId !== event.pointerId) return
      const dx = event.screenX - resizing.startX
      const dy = event.screenY - resizing.startY
      const fx = (resizing.width + dx) / resizing.width
      const fy = (resizing.height + dy) / resizing.height
      const factor = Math.min(2.2, Math.max(0.45, (fx + fy) / 2))
      pendingResize = {
        width: Math.round(resizing.width * factor),
        height: Math.round(resizing.height * factor),
      }
      if (!resizeRaf) {
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0
          if (pendingResize) window.petAPI.resize(pendingResize.width, pendingResize.height, false).catch(() => {})
        })
      }
    })
    const endResize = (event) => {
      if (resizing?.pointerId !== event.pointerId) return
      resizing = null
      state.resizing = false
      document.body.classList.remove('grip-drag')
      if (resizeRaf) cancelAnimationFrame(resizeRaf)
      resizeRaf = 0
      const finalSize = pendingResize
      pendingResize = null
      requestedBubbleSpace = null
      if (finalSize) {
        window.petAPI.resize(finalSize.width, finalSize.height).then(layoutBubble).catch(() => {})
      } else {
        layoutBubble()
      }
    }
    window.addEventListener('pointerup', endResize)
    window.addEventListener('pointercancel', endResize)
    gripEl.addEventListener('lostpointercapture', endResize)
  }

  // —— UI 事件轮询 ——
  /** 处理 Host 推来的事件。 */
  function handleUiEvent(event) {
    if (!event || typeof event.type !== 'string') return
    switch (event.type) {
      case 'bubble':
        if (Number.isSafeInteger(event.performanceId) && event.performanceId > 0) showPerformanceBubble(event)
        else enqueueBubble(event.text, event.seconds)
        break
      case 'bubble-clear':
        if (event.performanceId == null || event.performanceId === state.bubbleCurrent?.performanceId) finishBubble()
        break
      case 'action':
      case 'render-commands':
        if (!state.character || (modelLoad && event.type === 'render-commands')) {
          pendingActions.push(event)
          if (pendingActions.length > 64) pendingActions.shift()
        }
        if (event.type === 'action') {
          state.character?.performAction(event)
        } else {
          for (const command of event.commands ?? []) modelRenderer?.applyCommand(command, { at: event.at })
        }
        break
      case 'live2d-model-changed':
        void refreshLive2D()
        break
      case 'temporary-outfit':
        applyConfig({ temporary_outfit: event.wearing })
        break
      case 'outfit':
        applyConfig({ wearing: event.wearing ?? event.outfit })
        break
      case 'mood': {
        const mood = event.mood || 'idle'
        const seconds = event.seconds ?? 6
        state.character?.setMood(mood, seconds)
        break
      }
      case 'shape':
        state.config.shape = event.shape ?? state.config.shape ?? 'small'
        if (Number.isFinite(event.scale)) state.config.scale = event.scale
        state.character?.setShape(state.config.shape, state.config.scale ?? 1)
        syncPanelFromConfig()
        break
      case 'config':
        applyConfig(event.config)
        break
      case 'visible':
        state.visible = !!event.value
        if (!state.visible) {
          closePanel()
          window.petAPI?.closeContextMenu?.()
          void setInteractive(false)
        }
        document.body.classList.toggle('standby', !state.visible)
        state.character?.setHidden(!state.visible)
        bubble.inert = !state.visible || !state.bubbleCurrent
        refreshBubbleHit()
        break
      case 'status':
        if (event.show === false) hideNotice()
        else showNotice(event.text || '正在等她醒过来…', event.hint)
        break
      case 'quit':
        // 用户/Agent 主动退出：通知 Host 清理其拥有的运行时。
        window.petAPI?.quit()
        break
      case 'host-shutdown':
        // Host 主动卸载/停止：只关闭 Electron，不再回调 Host 的 userQuit。
        window.petAPI?.shutdown()
        break
      default:
        break
    }
  }

  async function pollEvents() {
    while (!state.disposed) {
      let delay = EVENT_RETRY_MS
      try {
        const response = await fetch(pageEndpoint('pet/ui-events', { since: state.eventSince }))
        if (response.ok) {
          const payload = await response.json()
          for (const event of payload.events || []) {
            state.eventSince = Math.max(state.eventSince, event.id)
            handleUiEvent(event)
          }
          delay = EVENT_POLL_MS
        }
      } catch { /* 断线继续轮询 */ }
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }

  /** 应用配置（首次与热更新都走这里）。 */
  function applyConfig(config) {
    if (!config || typeof config !== 'object') return
    const outfit = config.wearing ?? config.outfit
    const temporary = config.temporary_outfit
    state.config = { ...state.config, ...config }
    if (Array.isArray(outfit)) state.config.outfit = [...outfit]
    if (Array.isArray(temporary)) state.config.temporary_outfit = [...temporary]
    if (state.character) configureCharacter(state.character)
    if (!state.visible) document.body.classList.add('standby')
    syncPanelFromConfig()
    layoutBubble()
  }

  // —— 启动 ——
  async function boot() {
    document.body.classList.remove('booting')
    document.body.classList.toggle('dsh-page-mode', surface === 'dsh-page')
    document.body.classList.toggle('dsh-below', embeddedBelow)
    document.body.classList.toggle('dsh-embedded', dshProxy && !fixedViewport)
    document.body.classList.toggle('dsh-fixed-viewport', fixedViewport)
    if (fixedViewport) document.body.style.setProperty('--embedded-headroom', `${headroom}px`)
    let info = {}
    if (state.browser) {
      document.body.classList.toggle('browser-mode', surface === 'browser')
      let remoteConfig = {}
      try {
        const response = await fetch(pageEndpoint('pet/config'))
        if (response.ok) {
          const payload = await response.json()
          remoteConfig = payload.config || {}
        }
      } catch { /* URL 参数作为离线回退 */ }
      info = {
        config: {
          ...remoteConfig,
          mode: pageParams.get('mode') || remoteConfig.mode || 'web',
          shape: pageParams.get('shape') ?? remoteConfig.shape ?? 'small',
          scale: Number(pageParams.get('scale')) || remoteConfig.scale || 1,
          startHidden: false,
        },
      }
    } else {
      try {
        info = (await window.petAPI?.boot()) ?? {}
      } catch (error) {
        log('error', 'boot 失败', error?.message || String(error))
      }
    }
    if (!state.browser && info.layout && window.petAPI.reserveBubbleSpace) {
      state.desktopLayout = info.layout
      document.body.classList.add('desktop-layout')
      document.body.style.setProperty('--desktop-top', `${info.layout.top}px`)
      document.body.style.setProperty('--desktop-right', `${info.layout.right}px`)
    }
    state.smoke = info.smoke === true
    applyConfig(info.config ?? {})

    if (state.config.startHidden && !state.smoke) {
      state.visible = false
      document.body.classList.add('standby')
    }

    void refreshLive2D()
    pollEvents()
    window.addEventListener('resize', () => {
      repositionPanel()
      layoutBubble()
    })
    window.addEventListener('error', (event) => log('error', '页面错误', event.message))
  }

  state.disposed = false
  const modelProbe = setInterval(() => { if (!document.hidden) void refreshLive2D() }, 4000)
  window.addEventListener('beforeunload', () => {
    state.disposed = true
    clearInterval(modelProbe)
    modelLoad?.controller.abort()
    state.character?.stop()
    modelRenderer?.dispose()
  })

  boot()
})()
