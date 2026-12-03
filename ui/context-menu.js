export const menuCss = `
.deepfish-context-menu {
  --menu-fg: var(--dsw-alias-label-primary, light-dark(#1a2433, #eef2f8));
  --menu-muted: var(--dsw-alias-label-secondary, light-dark(#4d5e72, #b9c5d5));
  --menu-border: var(--dsw-alias-border-l1, light-dark(#c5cfdc, #526277));
  --menu-accent: var(--dsw-alias-brand-primary, light-dark(#245caa, #9fc4ff));
  position: fixed;
  z-index: 20;
  box-sizing: border-box;
  width: min(252px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  padding: 8px 10px;
  overflow: auto;
  overscroll-behavior: contain;
  pointer-events: auto;
  color: var(--menu-fg);
  background: var(--dsw-alias-bg-overlay, light-dark(#fff, #1b283a));
  border: 1px solid var(--menu-border);
  border-radius: 10px;
  box-shadow: 0 5px 18px #1828423d;
  font: 13px/1.35 system-ui, sans-serif;
}
.deepfish-context-menu fieldset {
  min-width: 0;
  margin: 0 0 7px;
  padding: 2px 0;
  border: 0;
}
.deepfish-context-menu legend,
.deepfish-context-menu .deepfish-context-size-label {
  padding: 0;
  color: var(--menu-muted);
  font-size: 12px;
  font-weight: 600;
}
.deepfish-context-menu .deepfish-context-choices {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.deepfish-context-menu button {
  min-height: 27px;
  max-width: 100%;
  padding: 3px 6px;
  color: inherit;
  background: transparent;
  border: 1px solid var(--menu-border);
  border-radius: 6px;
  font: inherit;
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.deepfish-context-menu button[aria-pressed="true"] {
  color: var(--menu-accent);
  border-color: var(--menu-accent);
  background: color-mix(in srgb, var(--menu-accent) 10%, transparent);
}
.deepfish-context-menu button:hover:not([aria-disabled="true"]) {
  background: color-mix(in srgb, var(--menu-accent) 15%, transparent);
}
.deepfish-context-menu [aria-disabled="true"],
.deepfish-context-menu input:disabled { opacity: .55; cursor: default; }
.deepfish-context-menu :focus-visible { outline: 2px solid var(--menu-accent); outline-offset: 1px; }
.deepfish-context-menu .deepfish-context-size {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 4ch;
  align-items: center;
  column-gap: 8px;
  margin: 0 0 7px;
}
.deepfish-context-menu .deepfish-context-size-label { grid-column: 1 / -1; }
.deepfish-context-menu input[type="range"] { width: 100%; margin: 0; accent-color: var(--menu-accent); }
.deepfish-context-menu .deepfish-context-percent { text-align: end; font-variant-numeric: tabular-nums; }
.deepfish-context-menu .deepfish-context-actions {
  display: grid;
  gap: 2px;
  padding-top: 5px;
  border-top: 1px solid var(--menu-border);
}
.deepfish-context-menu .deepfish-context-actions button { border-color: transparent; }
.deepfish-context-menu .deepfish-context-note,
.deepfish-context-menu .deepfish-context-error { margin: 0 0 5px; overflow-wrap: anywhere; }
.deepfish-context-menu .deepfish-context-note { color: var(--menu-muted); font-size: 12px; }
.deepfish-context-menu .deepfish-context-error {
  color: var(--dsw-alias-state-error-primary, light-dark(#a82229, #ff9d9f));
}
.deepfish-context-menu .deepfish-context-error:empty { margin: 0; }
.deepfish-context-menu [hidden] { display: none; }
`

const messages = {
  zh: {
    title: '桌宠菜单', size: '窗口大小', mode: '显示模式', desktop: '独立浮窗', embedded: '网页内嵌',
    layer: '网页层级', top: '内容上方', below: '文字下方、背景上方', unavailable: '请先打开 DSH 网页',
    shape: '体型', small: '小只', chibi: 'Q 版', full: '全身', outfit: '服装 / 配饰', failure: '设置未能应用',
  },
  en: {
    title: 'DeepFish menu', size: 'Window size', mode: 'Display mode', desktop: 'Desktop window', embedded: 'Embedded in DSH',
    layer: 'Page layer', top: 'Above content', below: 'Between text and background', unavailable: 'Open the DSH web page first.',
    shape: 'Body type', small: 'Small', chibi: 'Chibi', full: 'Full body', outfit: 'Clothes and accessories', failure: 'Could not apply the setting',
  },
}

const minSize = 10
const maxSize = 45
const defaultSize = 20
const outfitLabels = {
  长裙: 'Long skirt', 胸口衣服: 'Chest covering', 脱鞋: 'Bare feet', 收起尾巴: 'Hide tail',
  黑框眼镜: 'Black glasses', 单片眼镜: 'Monocle', 钢盆: 'Steel bowl', 兔牙: 'Bunny teeth',
}

function normalizeSize(value) {
  return Number.isFinite(value) ? Math.min(maxSize, Math.max(minSize, Math.round(value))) : defaultSize
}

/** Create an unmounted popup. The caller installs menuCss and manages positioning, focus and dismissal. */
export function createPetMenu({ lang, getState, setSize, setPresentation, setAppearance, actions = [], close }) {
  const language = /^zh(?:-|$)/i.test(lang ?? 'zh') ? 'zh' : 'en'
  const t = messages[language]
  const element = document.createElement('div')
  element.className = 'deepfish-context-menu'
  element.lang = language
  element.tabIndex = -1
  element.setAttribute('role', 'dialog')
  element.setAttribute('aria-label', t.title)

  const sizeLabel = document.createElement('label')
  sizeLabel.className = 'deepfish-context-size'
  const sizeTitle = document.createElement('span')
  sizeTitle.className = 'deepfish-context-size-label'
  sizeTitle.textContent = t.size
  const slider = document.createElement('input')
  slider.type = 'range'
  slider.min = String(minSize)
  slider.max = String(maxSize)
  slider.step = '1'
  const sizeText = document.createElement('span')
  sizeText.className = 'deepfish-context-percent'
  sizeText.setAttribute('aria-hidden', 'true')
  sizeLabel.append(sizeTitle, slider, sizeText)

  const makeGroup = (title) => {
    const fieldset = document.createElement('fieldset')
    const legend = document.createElement('legend')
    const controls = document.createElement('div')
    controls.className = 'deepfish-context-choices'
    legend.textContent = title
    fieldset.append(legend, controls)
    return { fieldset, controls }
  }
  const makeButton = (label, click) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') !== 'true') click()
    })
    return button
  }

  const mode = makeGroup(t.mode)
  const layer = makeGroup(t.layer)
  const shape = makeGroup(t.shape)
  const outfit = makeGroup(t.outfit)
  const note = document.createElement('p')
  note.className = 'deepfish-context-note'
  note.textContent = t.unavailable
  const actionGroup = document.createElement('div')
  actionGroup.className = 'deepfish-context-actions'
  const error = document.createElement('p')
  error.className = 'deepfish-context-error'
  error.setAttribute('role', 'alert')
  element.append(sizeLabel, mode.fieldset, layer.fieldset, note, shape.fieldset, outfit.fieldset, actionGroup, error)

  let state = {}
  let stateRevision = 0
  let busy = false
  let sizeDraft = null
  let sizing = false
  let queuedSize = null
  const outfitButtons = new Map()

  function showError(cause) {
    error.textContent = typeof cause === 'string' ? cause : cause?.message || t.failure
  }

  function showSize(percent) {
    if (slider.valueAsNumber !== percent) slider.value = String(percent)
    sizeText.textContent = `${percent}%`
    slider.setAttribute('aria-valuetext', sizeText.textContent)
  }

  function setButtonState(button, disabled, pressed) {
    button.setAttribute('aria-disabled', String(disabled || busy))
    if (typeof pressed === 'boolean') button.setAttribute('aria-pressed', String(pressed))
  }

  function render() {
    showSize(sizeDraft ?? normalizeSize(state.windowPercent))
    slider.disabled = typeof setSize !== 'function' || !Number.isFinite(state.windowPercent)
    slider.setAttribute('aria-disabled', String(busy && !sizing))
    const unavailable = state.available === false
    for (const [id, button] of modeButtons) setButtonState(button, !setPresentation || (id === 'embedded' && unavailable), state.mode === id)
    for (const [id, button] of layerButtons) setButtonState(button, !setPresentation || unavailable, state.layer === id)
    note.hidden = !unavailable
    const config = state.config
    for (const [id, button] of shapeButtons) setButtonState(button, !setAppearance || !config, config?.shape === id)
    const visibleItems = [...new Set(state.outfitItems ?? [])].filter((item) => typeof item === 'string' && item)
    const wearing = new Set(config?.wearing ?? [])
    outfit.fieldset.hidden = !visibleItems.length
    for (const [item, button] of outfitButtons) {
      if (visibleItems.includes(item)) continue
      button.remove()
      outfitButtons.delete(item)
    }
    for (const [index, item] of visibleItems.entries()) {
      if (!outfitButtons.has(item)) {
        const label = language === 'en' ? outfitLabels[item] ?? item : item
        outfitButtons.set(item, makeButton(label, () => toggleOutfit(item)))
      }
      const button = outfitButtons.get(item)
      if (outfit.controls.children[index] !== button) outfit.controls.insertBefore(button, outfit.controls.children[index] ?? null)
      setButtonState(button, !setAppearance || !config, wearing.has(item))
    }
    for (const { button, action } of actionButtons) setButtonState(button, Boolean(action.disabled), action.checked)
  }

  function mergeState(patch) {
    if (!patch || typeof patch !== 'object') return
    const { mode, layer, available, config, outfitItems, windowPercent } = patch
    if (mode !== undefined) state.mode = mode
    if (layer !== undefined) state.layer = layer
    if (available !== undefined) state.available = available
    if (config !== undefined) state.config = config ? { ...state.config, ...config } : null
    if (Array.isArray(outfitItems)) state.outfitItems = outfitItems
    if (windowPercent !== undefined) state.windowPercent = windowPercent
  }

  function update(nextState) {
    stateRevision += 1
    mergeState(nextState)
    render()
  }

  async function run(operation, patch) {
    if (busy) return false
    busy = true
    showError('')
    render()
    try {
      const result = await operation()
      if (result === false || result?.ok === false) {
        throw new Error(result?.reason || result?.error || t.failure)
      }
      mergeState(patch)
      mergeState(result)
      return true
    } catch (cause) {
      showError(cause)
      return false
    } finally {
      busy = false
      render()
    }
  }

  async function commitSize(percent) {
    queuedSize = percent
    if (sizing) return
    sizing = true
    while (queuedSize !== null) {
      const next = queuedSize
      queuedSize = null
      if (next !== state.windowPercent) await run(() => setSize(next), { windowPercent: next })
      if (sizeDraft === next) sizeDraft = null
    }
    sizing = false
    render()
  }

  function addChoices(group, ids, onClick) {
    return ids.map((id) => {
      const button = makeButton(t[id], () => onClick(id))
      group.controls.append(button)
      return [id, button]
    })
  }

  const modeButtons = addChoices(mode, ['desktop', 'embedded'], (mode) => {
    if (mode !== state.mode) void run(() => setPresentation({ mode }), { mode })
  })
  const layerButtons = addChoices(layer, ['top', 'below'], (layer) => {
    if (layer !== state.layer) void run(() => setPresentation({ layer }), { layer })
  })
  const shapeButtons = addChoices(shape, ['small', 'chibi', 'full'], (shape) => {
    if (shape !== state.config?.shape) void run(() => setAppearance({ shape }), { config: { shape } })
  })
  function toggleOutfit(item) {
    const next = new Set(state.config?.wearing ?? [])
    if (next.has(item)) next.delete(item)
    else next.add(item)
    const wearing = [...next]
    void run(() => setAppearance({ wearing }), { config: { wearing } })
  }
  const actionButtons = actions.map((action) => {
    const button = makeButton(action.label, async () => {
      if (await run(() => action.onClick())) close?.()
    })
    actionGroup.append(button)
    return { button, action }
  })
  actionGroup.hidden = !actionButtons.length

  slider.addEventListener('input', () => {
    if (slider.disabled || (busy && !sizing)) {
      showSize(normalizeSize(state.windowPercent))
      return
    }
    sizeDraft = normalizeSize(slider.valueAsNumber)
    showSize(sizeDraft)
  })
  slider.addEventListener('change', () => {
    if (slider.disabled || (busy && !sizing)) return
    const percent = slider.valueAsNumber
    if (!Number.isInteger(percent) || percent < minSize || percent > maxSize) {
      sizeDraft = null
      render()
      return
    }
    sizeDraft = percent
    void commitSize(percent)
  })
  slider.addEventListener('blur', () => {
    if (sizing) return
    sizeDraft = null
    showSize(normalizeSize(state.windowPercent))
  })
  element.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    close?.()
  })

  showError('')
  render()
  try {
    const initial = getState?.()
    if (typeof initial?.then === 'function') {
      const revision = stateRevision
      Promise.resolve(initial).then((value) => {
        if (revision === stateRevision) update(value)
      }, (cause) => {
        if (revision === stateRevision) showError(cause)
      })
    } else {
      update(initial)
    }
  } catch (cause) {
    showError(cause)
  }
  return { element, update }
}
