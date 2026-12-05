window.__ModuleLoader__.load({
  id: 'dsh-whalegirl-l2d',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { createElement: h, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = React
    const namespace = 'deepfish.presentation'
    const positionKey = 'deepfish.embedded.position'
    const sizeKey = 'deepfish.embedded.window-percent'
    const setupDismissedKey = 'deepfish.live2d-setup.dismissed'
    const HANDLE_HIDE_MS = 1200
    let menuModule
    const translations = {
      zh: { title: '桌宠菜单', handle: '桌宠菜单，拖动可移动桌宠', closeBubble: '关闭气泡', playSkit: '演个小剧场', quit: '退出桌宠', failure: '设置未能应用', placement: '文字下方层级在对话页生效' },
      en: { title: 'DeepFish menu', handle: 'DeepFish menu, drag to move', closeBubble: 'Dismiss speech bubble', playSkit: 'Play a skit', quit: 'Quit DeepFish', failure: 'Could not apply the setting', placement: 'Behind-text placement applies on the conversation page' },
    }
    Object.assign(translations.zh, {
      setupTitle: '为 DeepFish 安装 Live2D', setupClose: '收起安装提示', setupOpen: 'Live2D 安装指南',
      setupModel: 'Live2D 模型',
      setupModelSource: '打开大肥鱼模型发布页',
      setupZip: '选择模型 ZIP', setupFolder: '选择模型文件夹', setupImporting: '正在导入模型…',
      setupModelPath: '请选择包含 model3.json、moc3 和贴图的完整模型。也可以把模型文件夹放到',
      setupStandardPath: '将作者发布的大肥鱼模型解压到以下目录，保留大肥鱼.model3.json 和配套文件。',
      setupRuntime: '此插件安装缺少 Mochi2D 渲染组件，请重新安装插件。', setupImported: '已导入',
      setupFallback: '资源准备好之前，会继续显示简化角色。',
    })
    Object.assign(translations.en, {
      setupTitle: 'Install Live2D for DeepFish', setupClose: 'Collapse setup guide', setupOpen: 'Live2D setup guide',
      setupModel: 'Live2D model',
      setupModelSource: 'Open the DeepFish model release page',
      setupZip: 'Choose model ZIP', setupFolder: 'Choose model folder', setupImporting: 'Importing model…',
      setupModelPath: 'Choose a complete model with its model3.json, moc3 and textures, or place its folder in',
      setupStandardPath: 'Extract the DeepFish model here and keep 大肥鱼.model3.json with its supporting files.',
      setupRuntime: 'Reinstall DeepFish to restore the bundled Mochi2D renderer.', setupImported: 'Imported',
      setupFallback: 'The simple character remains available while you prepare these files.',
    })
    const css = `
      [data-phase]:has(> [data-deepfish-underlay]) { isolation: isolate; }
      [data-deepfish-underlay] { position:absolute; inset:0; z-index:-1; pointer-events:none; }
      /* A mismatched iframe color scheme makes Chromium paint an opaque canvas. */
      .deepfish-embedded-frame { position:fixed; border:0; color-scheme:only light; background:transparent; pointer-events:none; }
      .deepfish-embedded-frame[data-below] { pointer-events:none; }
      .deepfish-embedded-handle {
        position:fixed; box-sizing:border-box; width:32px; height:32px; display:grid; place-items:center;
        color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-overlay); border:1px solid var(--dsw-alias-border-l1);
        font:inherit; border-radius:10px; cursor:grab; touch-action:none; z-index:2;
        opacity:0; pointer-events:none; transition:opacity 150ms ease;
      }
      .deepfish-embedded-handle[data-revealed],.deepfish-embedded-handle:focus-visible { opacity:1; pointer-events:auto; }
      .deepfish-embedded-handle:active { cursor:grabbing; }
      .deepfish-bubble-close {
        position:fixed; z-index:2; pointer-events:auto; border:1px solid var(--dsw-alias-border-l1); border-radius:6px;
        color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-overlay); cursor:pointer;
        font:18px/1 system-ui,sans-serif; padding:0; touch-action:manipulation;
      }
      .deepfish-bubble-close:hover,.deepfish-bubble-close:focus-visible { background:var(--dsw-alias-bg-hover); }
      .deepfish-menu-host { position:fixed; z-index:3; pointer-events:auto; }
      .deepfish-menu-host > .deepfish-context-menu { position:relative; }
      .deepfish-setup {
        position:fixed; inset-inline-end:16px; bottom:16px; z-index:4; pointer-events:auto;
        color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-overlay);
        border:1px solid var(--dsw-alias-border-l1); border-radius:14px;
        box-shadow:0 8px 28px color-mix(in srgb,var(--dsw-alias-label-primary) 15%,transparent);
        font:inherit; font-size:13px; line-height:1.5;
      }
      .deepfish-setup-panel { box-sizing:border-box; width:min(390px,calc(100vw - 32px)); max-height:calc(100dvh - 32px); overflow:auto; padding:16px; }
      .deepfish-setup header { display:flex; justify-content:space-between; align-items:center; gap:12px; }
      .deepfish-setup h2 { font-size:15px; font-weight:600; margin:0; }
      .deepfish-setup h3 { font-size:13px; font-weight:600; margin:0 0 4px; }
      .deepfish-setup-item { border-top:1px solid var(--dsw-alias-border-l1); padding-top:12px; margin-top:12px; }
      .deepfish-setup p { color:var(--dsw-alias-label-secondary); margin:6px 0 0; }
      .deepfish-setup code { display:block; overflow-wrap:anywhere; user-select:text; margin-top:5px; padding:5px 8px; background:var(--dsw-alias-bg-layer-2); border-radius:6px; }
      .deepfish-setup-links { display:flex; flex-wrap:wrap; gap:4px 12px; margin-top:8px; align-items:center; }
      .deepfish-setup-import { font:inherit; color:inherit; cursor:pointer; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; background:var(--dsw-alias-bg-layer-2); padding:5px 8px; }
      .deepfish-setup-import:disabled { cursor:wait; opacity:.6; }
      .deepfish-setup a { color:var(--dsw-alias-brand-primary); text-decoration:underline; text-underline-offset:2px; }
      .deepfish-setup > p:last-child { margin-top:12px; }
      button.deepfish-setup, .deepfish-setup-close { cursor:pointer; }
      button.deepfish-setup { padding:7px 12px; }
      .deepfish-setup-close { color:inherit; font:inherit; line-height:1; font-size:20px; padding:4px 8px; border:0; border-radius:6px; background:transparent; }
      .deepfish-setup-close:hover { background:var(--dsw-alias-bg-layer-2); }
      .deepfish-setup :focus-visible, button.deepfish-setup:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
    `

    function storedPosition() {
      try {
        const data = JSON.parse(localStorage.getItem(positionKey))
        if (Number.isFinite(data?.x) && Number.isFinite(data?.y)) return data
      } catch { /* unavailable browser storage */ }
      return null
    }

    function savePosition(position) {
      try { localStorage.setItem(positionKey, JSON.stringify(position)) } catch { /* unavailable browser storage */ }
    }

    function windowPercent(value) {
      const number = Number(value)
      return Number.isFinite(number) && number >= 10 && number <= 45 ? Math.round(number) : 20
    }

    function storedPercent() {
      try { return windowPercent(localStorage.getItem(sizeKey)) } catch { return 20 }
    }

    function rectSize(percent, bounds) {
      const usableHeight = Math.floor(Math.min(bounds?.height ?? innerHeight, innerHeight))
      const usableWidth = Math.floor(Math.min(bounds?.width ?? innerWidth, innerWidth))
      const headroom = Math.min(96, Math.max(32, Math.floor(usableHeight * 0.22)))
      const height = Math.max(1, Math.min(usableHeight - headroom - 16,
        Math.floor((usableWidth - 16) / 0.7), Math.round(usableHeight * percent / 100),
        Math.floor(1600 / Math.max(devicePixelRatio, 0.25))))
      return { width: Math.max(1, Math.round(height * 0.7)), height: height + headroom, headroom }
    }

    function loadMenu() {
      menuModule ??= import('/deepfish/view/context-menu.js').catch((error) => {
        menuModule = undefined
        throw error
      })
      return menuModule
    }

    function clampPosition(position, size, bounds) {
      const minimumX = (bounds?.left ?? 0) + 8
      const minimumY = (bounds?.top ?? 0) + 8
      return {
        x: Math.max(minimumX, Math.min((bounds?.right ?? innerWidth) - size.width - 8, position.x)),
        y: Math.max(minimumY, Math.min((bounds?.bottom ?? innerHeight) - size.height - 8, position.y)),
      }
    }

    async function post(path, data) {
      const response = await fetch(`/deepfish/view/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
      })
      const result = await response.json()
      if (!response.ok || !result.ok) throw new Error(result.reason || '')
      return result
    }

    function setupLink(href, text) {
      return h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text)
    }

    function modelFolderUpload(files) {
      const assets = files.filter((file) => /\.(?:json|moc3|png|jpe?g|webp|wav|ogg|mp3)$/i.test(file.name))
      const manifest = new TextEncoder().encode(JSON.stringify(assets.map((file) => ({ path: file.webkitRelativePath || file.name, size: file.size }))))
      const header = new Uint8Array(4)
      new DataView(header.buffer).setUint32(0, manifest.byteLength)
      return new Blob([header, manifest, ...assets], { type: 'application/x-deepfish-model-folder' })
    }

    function Live2DSetup({ setup, t, requested, onClose }) {
      const zipInput = useRef(null)
      const folderInput = useRef(null)
      const [progress, setProgress] = useState(null)
      const [collapsePreference, setCollapsePreference] = useState(() => {
        try { return localStorage.getItem(setupDismissedKey) === '1' } catch { return false }
      })
      const importEnabled = setup?.importEnabled === true
      const ready = Boolean(setup?.model && setup.runtimeAvailable)
      const collapsed = !requested && collapsePreference
      const control = useRef(null)
      const transferFocus = useRef(false)
      useLayoutEffect(() => {
        if (!requested && !transferFocus.current) return
        transferFocus.current = false
        control.current?.focus({ preventScroll: true })
      }, [collapsed, requested])
      function collapse(value) {
        transferFocus.current = !ready
        if (value) onClose()
        if (ready) return
        setCollapsePreference(value)
        try { localStorage.setItem(setupDismissedKey, value ? '1' : '0') } catch { /* storage unavailable */ }
      }
      async function upload(event, folder) {
        const files = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (!importEnabled || !files.length || progress?.busy) return
        setProgress({ busy: true })
        try {
          const response = await fetch('/deepfish/view/model/import', {
            method: 'POST',
            headers: { 'content-type': folder ? 'application/x-deepfish-model-folder' : 'application/zip' },
            body: folder ? modelFolderUpload(files) : files[0],
          })
          const result = await response.json()
          if (!response.ok || !result.ok) throw new Error(result.reason || t('failure'))
          setProgress({ text: `${t('setupImported')} ${result.name}` })
        } catch (error) {
          setProgress({ text: error.message || t('failure'), error: true })
        }
      }
      if (!setup || (ready && !requested)) return null
      if (collapsed) return h('button', { ref: control, type: 'button', className: 'deepfish-setup', onClick: () => collapse(false) }, t('setupOpen'))
      return h('section', { className: 'deepfish-setup deepfish-setup-panel', 'aria-labelledby': 'deepfish-setup-title' },
        h('header', null, h('h2', { id: 'deepfish-setup-title' }, t('setupTitle')),
          h('button', { ref: control, type: 'button', className: 'deepfish-setup-close', 'aria-label': t('setupClose'), onClick: () => collapse(true) }, '×')),
        h('div', { className: 'deepfish-setup-item' },
          h('h3', null, t('setupModel')),
          setup.model ? h('p', null, setup.model) : h(React.Fragment, null,
            h('p', null, t(importEnabled ? 'setupModelPath' : 'setupStandardPath')), h('code', null, setup.modelDir)),
          importEnabled && h('input', { hidden: true, ref: zipInput, type: 'file', accept: '.zip,application/zip', onChange: (event) => void upload(event, false) }),
          importEnabled && h('input', { hidden: true, ref: folderInput, type: 'file', webkitdirectory: '', multiple: true, onChange: (event) => void upload(event, true) }),
          h('div', { className: 'deepfish-setup-links' },
            importEnabled && h('button', { type: 'button', className: 'deepfish-setup-import', disabled: progress?.busy, onClick: () => zipInput.current?.click() }, t('setupZip')),
            importEnabled && h('button', { type: 'button', className: 'deepfish-setup-import', disabled: progress?.busy, onClick: () => folderInput.current?.click() }, t('setupFolder')),
            setupLink(setup.modelSource, t('setupModelSource'))),
          progress && h('p', { role: progress.error ? 'alert' : 'status' }, progress.busy ? t('setupImporting') : progress.text)),
        !setup.runtimeAvailable && h('p', null, t('setupRuntime')),
        !ready && h('p', null, t('setupFallback')))
    }

    function EmbeddedPet({ locale }) {
      useSyncExternalStore((notify) => locale.subscribe(notify), () => locale.getSnapshot())
      const t = locale.bind(namespace)
      const marker = useRef(null)
      const frame = useRef(null)
      const menuRef = useRef(null)
      const drag = useRef(null)
      const [client] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join(''))
      const [state, setState] = useState(null)
      const [target, setTarget] = useState(null)
      const [viewport, setViewport] = useState(() => [innerWidth, innerHeight, devicePixelRatio])
      const [percent, setPercent] = useState(storedPercent)
      const [position, setPosition] = useState(() => storedPosition() || { x: innerWidth - 170, y: innerHeight - 335 })
      const [bounds, setBounds] = useState(null)
      const [menu, setMenu] = useState(null)
      const [modelEditorOpen, setModelEditorOpen] = useState(false)
      const [bubbleTarget, setBubbleTarget] = useState(null)
      const [handleRevealed, setHandleRevealed] = useState(false)
      const handleTimer = useRef(null)
      const lastPointer = useRef(null)
      const menuApi = useRef(null)
      const currentMenuState = useRef(null)
      const currentGeometry = useRef(null)
      const modelImportEnabled = state?.live2dSetup?.importEnabled === true
      const embedded = state?.mode === 'embedded' && state.owner
      const below = embedded && state.layer === 'below'
      const petVisible = embedded && state.running && state.visible && !state.switching && (!below || target)
      const size = React.useMemo(() => rectSize(percent, below ? bounds : null), [percent, below, bounds, viewport])
      const located = clampPosition(position, size, below ? bounds : null)
      const gearX = Math.max(8, Math.min(innerWidth - 40, located.x + size.width - 24))
      const gearY = Math.max(8, Math.min(innerHeight - 40, located.y + size.height - 36))
      currentMenuState.current = { ...state, windowPercent: percent }
      currentGeometry.current = { size, located, bounds: below ? bounds : null }

      useEffect(() => {
        const controller = new AbortController()
        let timer
        let revision = 0
        async function poll() {
          clearTimeout(timer)
          const request = ++revision
          try {
            const active = document.visibilityState === 'visible' ? 1 : 0
            const response = await fetch(`/deepfish/view/state?client=${client}&active=${active}`, { cache: 'no-store', signal: controller.signal })
            if (!response.ok) throw new Error('DeepFish unavailable')
            const next = await response.json()
            if (request === revision && !controller.signal.aborted) setState(next)
          } catch {
            if (request === revision && !controller.signal.aborted) setState(null)
          } finally {
            if (request === revision && !controller.signal.aborted) timer = setTimeout(poll, 850)
          }
        }
        void poll()
        document.addEventListener('visibilitychange', poll)
        return () => {
          controller.abort()
          clearTimeout(timer)
          document.removeEventListener('visibilitychange', poll)
        }
      }, [client])

      useLayoutEffect(() => {
        if (!below) { setTarget(null); setBounds(null); return }
        // Older DSH builds expose no backdrop slot. The conversation root exposes its phase
        // on the element that paints its background. Isolate this root only while our portal is mounted.
        const shell = marker.current?.closest('[data-shell-overlay]')?.parentElement
        if (!shell) return
        const selector = '[data-phase="hero"], [data-phase="settling"], [data-phase="active"]'
        let current = null
        const resize = new ResizeObserver(() => { if (current) setBounds(current.getBoundingClientRect()) })
        const reconcile = () => {
          const next = Array.from(shell.querySelectorAll(selector)).find((node) =>
            !node.closest('[data-rightbar-col], [data-shell-overlay]') && node.getBoundingClientRect().width > 0) ?? null
          if (current === next) return
          resize.disconnect()
          current = next
          setTarget(current)
          setBounds(current?.getBoundingClientRect() ?? null)
          if (current) resize.observe(current)
        }
        const observer = new MutationObserver(reconcile)
        observer.observe(shell, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-phase'] })
        reconcile()
        return () => { observer.disconnect(); resize.disconnect() }
      }, [below])

      useEffect(() => {
        let dprQuery
        function resize() {
          dprQuery?.removeEventListener('change', resize)
          dprQuery = matchMedia(`(resolution: ${devicePixelRatio}dppx)`)
          dprQuery.addEventListener('change', resize)
          setViewport([innerWidth, innerHeight, devicePixelRatio])
        }
        resize()
        window.addEventListener('resize', resize)
        return () => { window.removeEventListener('resize', resize); dprQuery?.removeEventListener('change', resize) }
      }, [])

      function hideHandleSoon() {
        if (handleTimer.current !== null) return
        handleTimer.current = setTimeout(() => {
          handleTimer.current = null
          if (!drag.current) setHandleRevealed(false)
        }, HANDLE_HIDE_MS)
      }

      function revealHandle() {
        clearTimeout(handleTimer.current)
        handleTimer.current = null
        setHandleRevealed(true)
      }

      const showHandle = embedded && (petVisible || (below && !target))
      useEffect(() => {
        if (!showHandle) { setHandleRevealed(false); return }
        revealHandle()
        hideHandleSoon()
        return () => { clearTimeout(handleTimer.current); handleTimer.current = null }
      }, [showHandle])

      useEffect(() => {
        if (!showHandle) return
        const pointer = (event) => {
          const nearPet = event.clientX >= located.x - 14 && event.clientX <= Math.max(gearX + 45, located.x + size.width + 14) &&
            event.clientY >= located.y + size.headroom - 14 && event.clientY <= Math.max(gearY + 45, located.y + size.height + 14)
          if (nearPet || menu || drag.current) revealHandle()
          else hideHandleSoon()
        }
        const leave = (event) => { if (!event.relatedTarget) hideHandleSoon() }
        window.addEventListener('pointermove', pointer, { passive: true })
        window.addEventListener('pointerout', leave, { passive: true })
        if (!menu) hideHandleSoon()
        return () => { window.removeEventListener('pointermove', pointer); window.removeEventListener('pointerout', leave) }
      }, [showHandle, gearX, gearY, located.x, located.y, size, menu])

      useEffect(() => {
        if (!embedded) { setMenu(null); drag.current = null }
      }, [embedded])

      function move(x, y) {
        const session = drag.current
        if (!session || !Number.isFinite(x) || !Number.isFinite(y)) return
        if (!session.moved && Math.hypot(x - session.x, y - session.y) < 5) return
        session.moved = true
        session.position = clampPosition({ x: session.origin.x + x - session.x, y: session.origin.y + y - session.y }, size, below ? bounds : null)
        setMenu(null)
        setPosition(session.position)
      }

      function stopDrag() {
        const session = drag.current
        drag.current = null
        if (session?.moved) savePosition(session.position)
        return session?.moved
      }

      function openMenu(x, y) {
        setMenu({ x, y })
      }

      useLayoutEffect(() => { setBubbleTarget(null) }, [petVisible, below, state?.frames, size.headroom])

      useEffect(() => {
        if (!petVisible) return
        const hitAt = (x, y) => {
          const iframe = frame.current
          if (iframe && !drag.current) {
            const hit = x >= 0 && y >= 0 && x < size.width && y < size.height && iframe.contentWindow?.deepfishHitTest?.(x, y)
            iframe.style.pointerEvents = hit ? 'auto' : 'none'
          }
        }
        const hitTest = (event) => {
          lastPointer.current = { x: event.clientX, y: event.clientY }
          hitAt(event.clientX - located.x, event.clientY - located.y)
        }
        const losePointer = () => { lastPointer.current = null }
        const receive = (event) => {
          if (event.origin !== location.origin || event.source !== frame.current?.contentWindow) return
          const { type, x, y, target } = event.data ?? {}
          if (type === 'deepfish:bubble-target') {
            if (below) {
              const valid = Number.isSafeInteger(target?.revision) && [target.x, target.y, target.width, target.height].every(Number.isFinite)
              setBubbleTarget(valid ? { ...target, source: event.source } : null)
            } else if (lastPointer.current) {
              hitAt(lastPointer.current.x - located.x, lastPointer.current.y - located.y)
            }
            return
          }
          if (below) return
          if (type === 'deepfish:close-menu') setMenu(null)
          if (type === 'deepfish:drag-end') { stopDrag(); return }
          if (!Number.isFinite(x) || !Number.isFinite(y)) return
          if (type === 'deepfish:pointer') {
            lastPointer.current = { x: located.x + x, y: located.y + y }
            hitAt(x, y)
            if ((x >= 0 && x <= size.width && y >= size.headroom - 14 && y <= size.height) || menu || drag.current) revealHandle()
            else hideHandleSoon()
          }
          if (type === 'deepfish:menu') openMenu(located.x + x, located.y + y)
          if (type === 'deepfish:drag-start') drag.current = { x, y, origin: located }
          if (type === 'deepfish:drag-move') move(x, y)
        }
        if (!below) {
          window.addEventListener('pointermove', hitTest, { passive: true })
          document.documentElement.addEventListener('pointerleave', losePointer)
        }
        window.addEventListener('message', receive)
        return () => {
          window.removeEventListener('pointermove', hitTest)
          document.documentElement.removeEventListener('pointerleave', losePointer)
          window.removeEventListener('message', receive)
        }
      }, [petVisible, below, located.x, located.y, size, bounds, menu])

      useLayoutEffect(() => {
        if (!menu || !menuRef.current) return
        const element = menuRef.current
        const moveMenu = () => {
          const { width, height } = element.getBoundingClientRect()
          element.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, menu.x))}px`
          element.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, menu.y))}px`
        }
        const observer = new ResizeObserver(moveMenu)
        observer.observe(element)
        moveMenu()
        return () => observer.disconnect()
      }, [menu, viewport])

      useEffect(() => {
        if (!menu) return
        const close = (event) => {
          if (event.key === 'Escape' || (event.type === 'pointerdown' && !menuRef.current?.contains(event.target) && !event.target.closest?.('.deepfish-embedded-handle'))) setMenu(null)
        }
        window.addEventListener('keydown', close)
        window.addEventListener('pointerdown', close)
        return () => { window.removeEventListener('keydown', close); window.removeEventListener('pointerdown', close) }
      }, [menu])

      useEffect(() => {
        const parent = menuRef.current
        if (!menu || !parent) return
        let active = true
        loadMenu().then(({ createPetMenu, menuCss }) => {
          if (!active) return
          const style = document.createElement('style')
          style.textContent = menuCss
          const api = createPetMenu({
            lang: locale.getSnapshot().active,
            getState: () => currentMenuState.current,
            setSize(next) {
              const value = windowPercent(next)
              const { size: previous, located, bounds } = currentGeometry.current
              const size = rectSize(value, bounds)
              const position = clampPosition({ x: located.x + (previous.width - size.width) / 2,
                y: located.y + previous.height - size.height }, size, bounds)
              currentGeometry.current = { size, located: position, bounds }
              setPercent(value)
              setPosition(position)
              savePosition(position)
              try { localStorage.setItem(sizeKey, String(value)) } catch { /* storage unavailable */ }
              return { windowPercent: value }
            },
            async setPresentation(change) {
              const result = await post('presentation', change)
              setState((current) => current && { ...current, ...result, switching: false })
              setMenu(null)
              return result
            },
            async setAppearance(change) {
              await post('settings', change)
              setState((current) => current?.config && { ...current, config: { ...current.config, ...change } })
            },
            actions: [{
              label: t('playSkit'),
              onClick: () => post('settings', { playSkit: true }),
            }, ...(modelImportEnabled ? [{
              label: t('setupModel'),
              onClick() { setModelEditorOpen(true) },
            }] : []), {
              label: t('quit'),
              async onClick() {
                await post('quit', { client })
                setState((current) => current && { ...current, running: false, visible: false })
              },
            }],
            close: () => setMenu(null),
          })
          menuApi.current = api
          parent.replaceChildren(style, api.element)
          api.element.focus({ preventScroll: true })
        }).catch(() => {
          if (active) parent.textContent = t('failure')
        })
        return () => { active = false; menuApi.current = null; parent.replaceChildren() }
      }, [menu, locale, modelImportEnabled])

      useEffect(() => {
        if (menu) menuApi.current?.update(currentMenuState.current)
      }, [menu, state, percent])

      const scene = petVisible ? h('iframe', {
        ref: frame, className: 'deepfish-embedded-frame', title: 'DeepFish',
        src: `/deepfish/view/index.html?surface=dsh&fixedViewport=1&headroom=${size.headroom}${below ? '&layer=below' : ''}`,
        referrerPolicy: 'no-referrer', 'aria-hidden': below || undefined, tabIndex: -1,
        'data-below': below || undefined, style: { left: located.x, top: located.y, width: size.width, height: size.height },
      }) : null
      const bubbleClose = below && petVisible && bubbleTarget && h('button', {
        type: 'button', className: 'deepfish-bubble-close', title: t('closeBubble'), 'aria-label': t('closeBubble'),
        style: { left: located.x + bubbleTarget.x, top: located.y + bubbleTarget.y, width: bubbleTarget.width, height: bubbleTarget.height },
        onClick: () => {
          if (bubbleTarget.source === frame.current?.contentWindow) bubbleTarget.source.deepfishDismissBubble?.(bubbleTarget.revision)
        },
      }, '×')
      const desktopMenu = menu && embedded && h('div', { ref: menuRef, className: 'deepfish-menu-host' })
      const handle = showHandle && h('button', {
        type: 'button', className: 'deepfish-embedded-handle', title: t('handle'), 'aria-label': t('handle'),
        'data-revealed': handleRevealed || !!menu || undefined,
        style: { left: gearX, top: gearY },
        onPointerEnter: revealHandle,
        onPointerLeave: hideHandleSoon,
        onContextMenu: (event) => { event.preventDefault(); openMenu(event.clientX, event.clientY) },
        onClick: (event) => { if (event.detail === 0) openMenu(located.x + size.width, located.y + size.height - 36) },
        onPointerDown: (event) => {
          if (event.button !== 0) return
          revealHandle()
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { x: event.clientX, y: event.clientY, origin: located }
        },
        onPointerMove: (event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event.clientX, event.clientY) },
        onPointerUp: (event) => {
          if (event.button !== 0 || !drag.current) return
          if (!stopDrag()) openMenu(event.clientX, event.clientY)
          hideHandleSoon()
        },
        onPointerCancel: () => { stopDrag(); hideHandleSoon() },
      }, '⚙')
      return h(React.Fragment, null, h('span', { ref: marker, hidden: true }),
        below ? target && scene && createPortal(h('div', { 'data-deepfish-underlay': '' }, scene), target) : scene,
        handle, bubbleClose, desktopMenu, h(Live2DSetup, {
          setup: state?.live2dSetup, t, requested: modelImportEnabled && modelEditorOpen, onClose: () => setModelEditorOpen(false),
        }))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const off = Object.entries(translations).map(([language, dictionary]) => ctx.locale.register(namespace, language, dictionary))
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = css
          document.head.append(style)
          return () => { style.remove(); off.forEach((dispose) => dispose()) }
        }, 'DeepFish styles and translations')
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'deepfish.embedded', order: -20,
        }, () => h(EmbeddedPet, { locale: ctx.locale })))
      },
    }
  },
})
