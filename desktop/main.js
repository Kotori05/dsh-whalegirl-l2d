'use strict'
/**
 * DeepFish 桌宠 —— Electron 主进程。
 *
 * 只做「桌面窗口该做的事」（任务书 §2.3）：透明窗口、置顶、任务栏隐藏、鼠标
 * 穿透切换、位置/DPI/显示器、托盘、以及和 Host 的心跳/租约。角色业务逻辑不
 * 在这里（那在 DeepFish 运行时里），页面也不碰 Node API。
 *
 * 安全基线（任务书 §7.2）：
 *   contextIsolation: true / nodeIntegration: false / sandbox: true /
 *   webSecurity: true；preload 只暴露类型化的最小 API；拒绝一切导航和新窗口；
 *   页面拿不到控制通道 token（帧和 UI 事件用的是单次票据）。
 *
 * 生命周期：Host 通过环境变量把控制通道地址、token、nonce 交进来；心跳失败会
 * 先尝试从 control.json 重新接管新 Host（插件热重载），仍然没 Host 才在
 * Host Lease 宽限期后自己退出——不会无限期留孤儿进程。
 */
const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, protocol, screen, session, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { sanitizeWindowState, MIN_WIDTH, MIN_HEIGHT } = require('../src/window-state.cjs')

const DESKTOP_LAYOUT = { minTop: 96, maxTop: 224, right: 44 }
const MIN_SIZE_PERCENT = 10
const MAX_SIZE_PERCENT = 45
const CHARACTER_ASPECT = 0.7
const MAX_RENDER_SIZE = 1600
const MENU_SCHEME = 'deepfish-menu'
const MENU_URL = `${MENU_SCHEME}://popup/menu.html`
const MENU_WIDTH = 276
const MENU_SESSION = 'deepfish-context-menu'
const menuAssets = new Map([
  ['/menu.html', { file: path.join(__dirname, 'menu.html'), type: 'text/html; charset=utf-8' }],
  ['/menu.js', { file: path.join(__dirname, 'menu.js'), type: 'text/javascript; charset=utf-8' }],
  ['/context-menu.js', { file: path.join(__dirname, '../ui/context-menu.js'), type: 'text/javascript; charset=utf-8' }],
])
protocol.registerSchemesAsPrivileged([{ scheme: MENU_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true } }])
let bubbleSpace = DESKTOP_LAYOUT.minTop
const env = process.env
const SMOKE_DIR = (() => {
  const arg = process.argv.find((value) => value.startsWith('--smoke='))
  return arg ? arg.slice('--smoke='.length) : null
})()

let config = parseJson(env.DEEP_PET_CONFIG, {}) || {}
let controlUrl = env.DEEP_PET_CONTROL_URL || ''
let controlToken = env.DEEP_PET_CONTROL_TOKEN || ''
let nonce = env.DEEP_PET_NONCE || ''
const hostPid = Number(env.DEEP_PET_HOST_PID || 0)
let leaseMs = Number(env.DEEP_PET_LEASE_TIMEOUT || 90000)
const controlFile = env.DEEP_PET_CONTROL_FILE || ''

let win = null
let tray = null
let interactive = false
// 位置锁定：防止误拖；状态一起存进 window-state.json
let locked = false
let quitting = false
let userQuit = false
let framesUrl = ''
let uiUrl = ''
let heartbeatTimer = null
let healthTimer = null
let healthFailures = 0
let graceStartedAt = 0
let firstFrameAt = 0
let lastState = null
let smokeTimer = null
let lastHostSeen = 0
let sendStateReport = null
let contextMenu = null
let menuSession = null
let menuSettingsQueue = Promise.resolve()
const WEAR_ITEMS = ['长裙', '胸口衣服', '脱鞋', '收起尾巴', '黑框眼镜', '单片眼镜', '钢盆', '兔牙']
/** 当前一次拖动会话：锚定 Main 侧 DIP 光标和窗口初始尺寸。 */
let dragSession = null

/** 容错 JSON。 */
function parseJson(text, fallback) {
  if (!text) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** 数值夹取。 */
function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

/** 打日志：本地文件 + Host（如果还连得上）。 */
function log(level, ...args) {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${args.map((item) => (typeof item === 'string' ? item : safeString(item))).join(' ')}`
  try {
    fs.appendFileSync(path.join(env.TEMP || '.', 'deepfish-electron.log'), line + '\n')
  } catch { /* ignore */ }
  if (level === 'error') console.error(line)
  else console.log(line)
  post('/pet/log', { level, line, source: 'electron' }).catch(() => {})
}

/** JSON 化并限制长度。 */
function safeString(value) {
  try {
    const text = JSON.stringify(value)
    return text.length > 600 ? text.slice(0, 600) + '…' : text
  } catch {
    return String(value)
  }
}

/**
 * 调 Host 控制通道。
 * @param {string} route 路径。
 * @param {any} body 请求体（GET 传 undefined）。
 * @param {AbortSignal} [signal] 请求超时或取消。
 */
async function post(route, body, signal) {
  if (!controlUrl || !controlToken) throw new Error('没有控制通道')
  const response = await fetch(controlUrl + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  const text = await response.text()
  const result = text ? parseJson(text, null) : null
  if (!response.ok) throw new Error(result?.reason || result?.error || `HTTP ${response.status}`)
  return result
}

/**
 * 握手：确认 Host 身份并拿到配置、帧地址、页面地址。
 * @returns {Promise<boolean>} 是否成功。
 */
async function handshake() {
  const payload = await post('/pet/hello', { nonce, pid: process.pid, version: app.getVersion(), electron: process.versions.electron })
  if (!payload || payload.ok !== true) throw new Error('握手被拒')
  config = { ...config, ...(payload.config || {}) }
  framesUrl = payload.framesUrl
  uiUrl = payload.uiUrl
  if (payload.leaseMs) leaseMs = payload.leaseMs
  lastHostSeen = Date.now()
  return true
}

/**
 * 从 control.json 重新接管一个新 Host（插件热重载）。
 * @returns {Promise<boolean>} 是否接管成功。
 */
async function reattach() {
  if (!controlFile) return false
  let parsed
  try {
    parsed = parseJson(fs.readFileSync(controlFile, 'utf8'), null)
  } catch {
    return false
  }
  if (!parsed || parsed.state !== 'running') return false
  // nonce 变了也要重新接：插件热重载会换 nonce，端口/token 可能恰好没变
  if (parsed.token === controlToken && parsed.url === controlUrl && parsed.nonce === nonce) return false
  const previous = { controlUrl, controlToken, nonce }
  controlUrl = parsed.url
  controlToken = parsed.token
  nonce = parsed.nonce
  try {
    const previousUiUrl = uiUrl
    await handshake()
    // 新 Host 会轮换页面会话票据与随机 URL 前缀；复用 BrowserWindow，但重新加载页面，
    // 让帧流、UI 事件和控制面板都使用新 Host 的有效票据。
    if (win && !win.isDestroyed() && uiUrl && uiUrl !== previousUiUrl) {
      try {
        closeContextMenu()
        await win.loadURL(uiUrl)
        log('info', '桌宠页面已接入新 Host 会话')
      } catch (error) {
        log('warn', 'Host 已接管，但桌宠页面刷新失败', error?.message || String(error))
      }
    }
    log('info', '已接管新 Host', parsed.url)
    return true
  } catch (error) {
    controlUrl = previous.controlUrl
    controlToken = previous.controlToken
    nonce = previous.nonce
    return false
  }
}

/** 心跳：把窗口状态报给 Host。 */
function startHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  const reportState = () => {
    if (quitting) return
    const measured = win && !win.isDestroyed() ? win.getBounds() : null
    const display = measured ? screen.getDisplayMatching(measured) : null
    // getBounds() 的取整会随位置产生 1 DIP 的波动，使用对齐后的尺寸计算渲染像素。
    const bounds = measured ? clampToDisplay(measured, display) : null
    post('/pet/state', {
      bounds,
      contentSize: bounds ? characterBounds(bounds) : null,
      surface: 'desktop',
      interactive,
      frames: firstFrameAt ? { firstFrameAt } : null,
      visible: !!(win && win.isVisible()),
      display: display?.id ?? null,
      // 显示器缩放：Host 用它把 DIP 换算成渲染器的物理像素
      scaleFactor: display?.scaleFactor ?? 1,
    })
      .then(() => {
        lastHostSeen = Date.now()
        healthFailures = 0
      })
      .catch(() => { /* healthTimer 负责判定 */ })
  }
  sendStateReport = reportState
  // 立即上报一次，启动后不必等 5 秒才把渲染器从低分辨率切到显示器物理像素。
  reportState()
  heartbeatTimer = setInterval(reportState, 5000)
  heartbeatTimer.unref?.()
}

/** 判活 + 租约。 */
function startLeaseWatch() {
  if (healthTimer) clearInterval(healthTimer)
  healthTimer = setInterval(async () => {
    if (quitting) return
    try {
      const response = await fetch(`${controlUrl}/health`)
      if (!response.ok) throw new Error('bad health')
      await response.json()
      healthFailures = 0
      graceStartedAt = 0
      lastHostSeen = Date.now()
      return
    } catch {
      healthFailures += 1
    }
    // 先试着重连 / 接管（插件热重载时 Host 会换端口和 token）
    if (await reattach()) {
      healthFailures = 0
      graceStartedAt = 0
      return
    }
    if (healthFailures < 2) return
    if (!graceStartedAt) {
      graceStartedAt = Date.now()
      log('warn', '和 Host 失去联系，开始租约倒计时', leaseMs)
    }
    if (Date.now() - graceStartedAt > leaseMs) {
      log('warn', 'Host Lease 到期，桌宠自行退出')
      void quitApp({ userQuit: false, reason: 'lease-expired' })
    }
  }, 5000)
  healthTimer.unref?.()
}

/** 生成托盘图标（程序化画一条鱼，不依赖外部素材）。 */
function trayIcon() {
  const size = 32
  const pixels = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = (x - size / 2) / (size / 2)
      const ny = (y - size / 2) / (size / 2)
      const body = (nx + 0.1) ** 2 / 0.62 + ny ** 2 / 0.32
      const tail = nx > 0.45 && Math.abs(ny) < 0.55 - (nx - 0.45) * 0.3
      const inFish = body <= 1 || tail
      const eye = (nx + 0.45) ** 2 + (ny + 0.12) ** 2 < 0.012
      const index = (y * size + x) * 4
      if (!inFish) {
        pixels[index + 3] = 0
        continue
      }
      const light = eye ? 20 : 210 - Math.round(Math.abs(ny) * 90)
      pixels[index] = eye ? 20 : Math.round(light * 0.55)
      pixels[index + 1] = eye ? 30 : Math.round(light * 0.85)
      pixels[index + 2] = eye ? 45 : 255
      pixels[index + 3] = 255
    }
  }
  return nativeImage.createFromBuffer(encodePng(size, size, pixels))
}

/**
 * 最小 PNG 编码（RGBA，无滤波）。
 * @param {number} width 宽。
 * @param {number} height 高。
 * @param {Buffer} rgba 像素。
 * @returns {Buffer} PNG。
 */
function encodePng(width, height, rgba) {
  const crcTable = (() => {
    const table = new Int32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c
    }
    return table
  })()
  const crc32 = (buffer) => {
    let c = 0xffffffff
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length, 0)
    const typeBuffer = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
    return Buffer.concat([length, typeBuffer, data, crc])
  }
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** 存档和渲染器使用角色矩形，透明留白只计入桌面窗口。 */
function characterBounds(bounds) {
  return {
    x: bounds.x,
    y: bounds.y + bubbleSpace,
    width: bounds.width - DESKTOP_LAYOUT.right,
    height: bounds.height - bubbleSpace,
  }
}

function paddedBounds(bounds) {
  return {
    x: bounds.x,
    y: bounds.y - bubbleSpace,
    width: bounds.width + DESKTOP_LAYOUT.right,
    height: bounds.height + bubbleSpace,
  }
}

/** 默认位置：主显示器右下角，留一点边距。 */
function defaultBounds(size) {
  const display = screen.getPrimaryDisplay()
  const area = display.workArea
  const width = Math.min(size.width, Math.round(area.width * 0.6))
  const height = Math.min(size.height, Math.round(area.height * 0.9))
  return {
    x: Math.round(area.x + area.width - width - Math.round(16 * (display.scaleFactor || 1))),
    y: Math.round(area.y + area.height - height),
    width,
    height,
  }
}

/** 把窗口夹到某块显示器的可见区域里。 */
function clampToDisplay(bounds, display = screen.getDisplayMatching(bounds)) {
  const { workArea, bounds: displayBounds, scaleFactor } = display
  // 对齐窗口的两条边，使常用 Windows DPI 下的 DIP ↔ 物理像素转换可逆。
  // 125% 和 175% 每 4 DIP 对齐一次，150% 每 2 DIP，整数缩放无需特别处理。
  const step = process.platform === 'win32'
    ? [1, 2, 4].find((value) => Math.abs(value * scaleFactor - Math.round(value * scaleFactor)) < 1e-6) ?? 1
    : 1
  const width = Math.min(Math.round(bounds.width / step), Math.floor(workArea.width / step)) * step
  const height = Math.min(Math.round(bounds.height / step), Math.floor(workArea.height / step)) * step
  const align = (value, origin, min, max) => origin + clamp(
    Math.round((value - origin) / step), Math.ceil((min - origin) / step), Math.floor((max - origin) / step),
  ) * step
  return {
    x: align(bounds.x, displayBounds.x, workArea.x, workArea.x + workArea.width - width),
    y: align(bounds.y, displayBounds.y, workArea.y, workArea.y + workArea.height - height),
    width,
    height,
  }
}

/** 建窗口。 */
async function createWindow() {
  if (!uiUrl) throw new Error('没有页面地址')
  const size = config.size || { width: 420, height: 600 }
  const paddedSize = paddedBounds({ x: 0, y: 0, ...size })
  let bounds = clampToDisplay(defaultBounds(paddedSize))
  const stateFile = process.env.DEEP_PET_WINDOW_STATE || ''
  if (stateFile) {
    try {
      const savedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      const restored = sanitizeWindowState(
        savedState,
        screen.getAllDisplays().map((display) => display.workArea),
        characterBounds(bounds),
      )
      const display = screen.getDisplayMatching(restored.bounds)
      const minimum = minimumCharacterSize(display)
      // The legacy state validator raises dimensions to 120×160. Keep valid sizes saved by the slider.
      const savedWidth = Number(savedState?.width)
      const savedHeight = Number(savedState?.height)
      if (Number.isFinite(Number(savedState?.x)) && Number.isFinite(Number(savedState?.y))) {
        if (savedWidth > 0 && savedWidth < MIN_WIDTH) restored.bounds.width = Math.max(minimum.width, Math.round(savedWidth))
        if (savedHeight > 0 && savedHeight < MIN_HEIGHT) restored.bounds.height = Math.max(minimum.height, Math.round(savedHeight))
      }
      bounds = clampToDisplay(paddedBounds(restored.bounds), display)
      locked = restored.locked
    } catch { /* 第一次启动没有这个文件，或文件坏了 */ }
  }
  win = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: true, // 非聚焦窗口在部分 Windows 上收不到鼠标，拖动/滚轮会全失效
    alwaysOnTop: config.alwaysOnTop !== false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: env.DEEP_PET_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
      devTools: env.DEEPFISH_DEVTOOLS === '1',
    },
  })

  // Windows 的窗口构造过程会重复把 DIP 尺寸换成物理像素。创建后应用一次对齐好的矩形。
  if (process.platform === 'win32') win.setBounds(bounds, false)
  win.setOpacity(clamp(Number(config.opacity) || 1, 0.2, 1))
  if (config.alwaysOnTop !== false) win.setAlwaysOnTop(true, 'screen-saver')
  // 透明留白可穿透，Windows 继续转发鼠标移动给页面，由角色和控件命中切回交互。
  interactive = config.clickThrough === false
  win.setIgnoreMouseEvents(!interactive, { forward: true })

  // 安全：不给任何导航和新窗口机会
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-attach-webview', (event) => event.preventDefault())

  // 拖动或缩放时防抖写入 window-state.json；手势完成时立即写入。
  if (stateFile) {
    let saveTimer = null
    const saveBounds = () => {
      clearTimeout(saveTimer)
      saveTimer = null
      if (!win || win.isDestroyed()) return
      try {
        fs.mkdirSync(path.dirname(stateFile), { recursive: true })
        fs.writeFileSync(stateFile, JSON.stringify({ ...characterBounds(clampToDisplay(win.getBounds())), locked }))
      } catch { /* 存不下不影响使用 */ }
    }
    const scheduleSave = () => {
      clearTimeout(saveTimer)
      saveTimer = setTimeout(() => {
        saveBounds()
        sendStateReport?.()
      }, 400)
    }
    win.on('move', scheduleSave)
    win.on('resize', scheduleSave)
    win.once('closed', () => clearTimeout(saveTimer))
    lastSaveBounds = saveBounds
    win.setMovable(!locked)
  }

  win.once('ready-to-show', () => {
    win.showInactive()
    log('info', '窗口就绪')
  })

  win.on('closed', () => {
    win = null
    dragSession = null
    closeContextMenu()
  })

  screen.on('display-metrics-changed', () => { reposition(); sendStateReport?.() })
  screen.on('display-added', () => { reposition(); sendStateReport?.() })
  screen.on('display-removed', () => { reposition(); sendStateReport?.() })

  await win.loadURL(uiUrl)
  log('info', '页面已加载')
  if (SMOKE_DIR) {
    smokeTimer = setTimeout(() => finishSmoke('timeout'), 25000)
    smokeTimer.unref?.()
  }
  return win
}

/** 显示器变化后重新夹一下位置。 */
function reposition() {
  if (!win || win.isDestroyed()) return
  const next = clampToDisplay(win.getBounds())
  win.setBounds(next)
}

/** 托盘菜单。 */
function buildTray() {
  if (tray) return
  try {
    tray = new Tray(trayIcon())
  } catch (error) {
    log('warn', '托盘图标建不起来', error.message)
    return
  }
  tray.setToolTip('DeepFish 桌宠')
  refreshTrayMenu()
  tray.on('click', () => toggleInteractive())
}

// 上次保存的窗口几何（锁定时也要写，所以单独抽出来）
var lastSaveBounds = null

/** 立刻把当前几何写盘（锁定/退出时用）。 */
function persistBounds() {
  if (!lastSaveBounds) return
  try { lastSaveBounds() } catch { /* ignore */ }
}

function minimumCharacterSize(display) {
  const sliderMinimum = display.workArea.height * MIN_SIZE_PERCENT / 100
  return {
    width: Math.max(1, Math.min(MIN_WIDTH, Math.round(sliderMinimum * CHARACTER_ASPECT))),
    height: Math.max(1, Math.min(MIN_HEIGHT, Math.round(sliderMinimum))),
  }
}

/** 缩放只改变角色尺寸，保留固定留白和角色的底部中心。 */
function resizeCharacter(width, height) {
  if (!win || win.isDestroyed() || !Number.isFinite(width) || !Number.isFinite(height)) return false
  const bounds = win.getBounds()
  const display = screen.getDisplayMatching(bounds)
  const current = characterBounds(clampToDisplay(bounds, display))
  const minimum = minimumCharacterSize(display)
  const bottom = current.y + current.height
  const work = display.workArea
  width = Math.max(minimum.width, Math.round(width))
  height = Math.max(minimum.height, Math.round(height))
  const fit = Math.min(
    1,
    (work.width - DESKTOP_LAYOUT.right) / width,
    (bottom - work.y - bubbleSpace) / height,
    MAX_RENDER_SIZE / ((display.scaleFactor || 1) * Math.max(width, height)),
  )
  if (fit <= 0) return false
  width = Math.max(1, Math.round(width * fit))
  height = Math.max(1, Math.round(height * fit))
  const next = clampToDisplay(paddedBounds({
    x: Math.round(current.x + (current.width - width) / 2),
    y: bottom - height,
    width,
    height,
  }), display)
  // DPI alignment can round the resized height up. Anchor the aligned bounds to the original bottom.
  win.setBounds(clampToDisplay({ ...next, y: bottom - next.height }, display), false)
  return true
}

function finishGeometryChange() {
  persistBounds()
  sendStateReport?.()
}

function windowSizePercent() {
  if (!win || win.isDestroyed()) return MIN_SIZE_PERCENT
  const bounds = win.getBounds()
  const { workArea } = screen.getDisplayMatching(bounds)
  return Math.round(100 * characterBounds(bounds).height / workArea.height)
}

function setHeightRatio(ratio) {
  if (!win || win.isDestroyed()) return false
  const { workArea } = screen.getDisplayMatching(win.getBounds())
  const height = workArea.height * ratio
  if (!resizeCharacter(height * CHARACTER_ASPECT, height)) return false
  finishGeometryChange()
  return true
}

function togglePositionLock() {
  if (!win || win.isDestroyed()) return
  locked = !locked
  win.setMovable(!locked)
  persistBounds()
  refreshTrayMenu()
}

async function openDataDirectory() {
  const dir = env.DEEP_PET_DATA_DIR
  if (!dir) return false
  const error = await shell.openPath(dir)
  if (error) return { ok: false, reason: error }
  return true
}

function reloadPetPage() {
  if (!win || win.isDestroyed()) return false
  win.reload()
  return true
}

const sizePresets = [
  { id: 'size-small', label: '小（1/7 屏高）', run: () => setHeightRatio(1 / 7) },
  { id: 'size-medium', label: '中（1/5 屏高）', run: () => setHeightRatio(1 / 5) },
  { id: 'size-large', label: '大（1/3 屏高）', run: () => setHeightRatio(1 / 3) },
]

/** 托盘与角色右键菜单共用的桌面操作。 */
function nativeMenuItems(exitReason) {
  return [
    {
      label: interactive ? '✓ 接收鼠标（点角色才生效）' : '  接收鼠标（点角色才生效）',
      click: () => toggleInteractive(),
    },
    {
      label: locked ? '✓ 锁定位置' : '  锁定位置',
      click: togglePositionLock,
    },
    {
      label: '窗口大小',
      submenu: sizePresets.map(({ label, run }) => ({ label, click: run })),
    },
    {
      label: '调试：打开开发者工具',
      visible: env.DEEPFISH_DEVTOOLS === '1',
      click: () => win && win.webContents.openDevTools({ mode: 'detach' }),
    },
    { type: 'separator' },
    {
      label: '在资源管理器里打开数据目录',
      click: () => { void openDataDirectory().catch((error) => log('warn', '数据目录打开失败', error.message)) },
    },
    { label: '演个小剧场', click: () => void playMenuSkit().catch((error) => log('warn', '小剧场启动失败', error.message)) },
    { label: '重载页面', click: reloadPetPage },
    { type: 'separator' },
    { label: '退出桌宠', click: () => { void quitApp({ userQuit: true, reason: exitReason }) } },
  ]
}

/** 重建托盘菜单（状态会变）。 */
function refreshTrayMenu() {
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'DeepFish 桌宠', enabled: false },
    { type: 'separator' },
    ...nativeMenuItems('tray'),
  ]))
}

async function readMenuConfig() {
  const payload = await post('/pet/config', undefined, AbortSignal.timeout(1500))
  return { ...config, ...payload?.config }
}

async function playMenuSkit() {
  const result = await post('/pet/control', { playSkit: true })
  return result?.ok === true
}

function menuActions() {
  const actions = [
    { id: 'skit', label: '演个小剧场', run: playMenuSkit },
    { id: 'interactive', label: '接收鼠标', checked: interactive, run: toggleInteractive },
    { id: 'lock', label: '锁定位置', checked: locked, run: togglePositionLock },
    ...sizePresets,
    { id: 'reload', label: '重载页面', run: reloadPetPage },
    { id: 'quit', label: '退出桌宠', run: () => quitApp({ userQuit: true, reason: 'menu' }) },
  ]
  if (env.DEEP_PET_DATA_DIR) actions.splice(-2, 0, { id: 'data', label: '打开数据目录', run: openDataDirectory })
  if (env.DEEPFISH_DEVTOOLS === '1') {
    actions.splice(-2, 0, { id: 'devtools', label: '打开开发者工具', run: () => win?.webContents.openDevTools({ mode: 'detach' }) })
  }
  return actions
}

function publicPresentation(value) {
  return { mode: value?.mode ?? 'desktop', layer: value?.layer ?? 'top', available: value?.available === true }
}

async function getContextMenuState() {
  const [settings, presentation] = await Promise.all([
    readMenuConfig().catch(() => config),
    post('/pet/presentation', undefined, AbortSignal.timeout(1500)).catch(() => null),
  ])
  const savedWearing = settings.wearing ?? settings.outfit
  return {
    ...publicPresentation(presentation),
    config: { shape: settings.shape ?? 'small', wearing: Array.isArray(savedWearing) ? savedWearing : [] },
    outfitItems: WEAR_ITEMS,
    windowPercent: windowSizePercent(),
    actions: menuActions().map(({ run, ...action }) => action),
  }
}

function updateMenuAppearance(patch) {
  const payload = {}
  if (['small', 'chibi', 'full'].includes(patch?.shape)) payload.shape = patch.shape
  if (Array.isArray(patch?.wearing)) payload.wearing = WEAR_ITEMS.filter((item) => patch.wearing.includes(item))
  if (!Object.keys(payload).length) return { ok: false, reason: '无效的外观设置' }
  const task = menuSettingsQueue.then(async () => {
    const result = await post('/pet/control', payload, AbortSignal.timeout(5000))
    if (result?.ok !== true) return { ok: false, reason: result?.error || '外观设置未能应用' }
    return { config: payload }
  })
  menuSettingsQueue = task.catch(() => {})
  return task
}

async function updateMenuPresentation(patch) {
  const payload = {}
  if (['desktop', 'embedded'].includes(patch?.mode)) payload.mode = patch.mode
  if (['top', 'below'].includes(patch?.layer)) payload.layer = patch.layer
  if (!Object.keys(payload).length) return { ok: false, reason: '无效的显示设置' }
  try {
    return publicPresentation(await post('/pet/presentation', payload))
  } catch (error) {
    return { ok: false, reason: error.message }
  }
}

function getMenuSession() {
  if (menuSession) return menuSession
  menuSession = session.fromPartition(MENU_SESSION)
  menuSession.setPermissionCheckHandler(() => false)
  menuSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  menuSession.protocol.handle(MENU_SCHEME, async (request) => {
    const url = new URL(request.url)
    const asset = url.host === 'popup' && !url.search && request.method === 'GET' && menuAssets.get(url.pathname)
    if (!asset) return new Response(null, { status: 404 })
    try {
      return new Response(await fs.promises.readFile(asset.file), {
        headers: { 'content-type': asset.type, 'x-content-type-options': 'nosniff' },
      })
    } catch (error) {
      log('warn', '桌面菜单资源加载失败', error.message)
      return new Response(null, { status: 404 })
    }
  })
  return menuSession
}

function closeContextMenu() {
  const popup = contextMenu?.popup
  if (popup && !popup.isDestroyed()) popup.destroy()
}

function popupBounds(cursor, area, height) {
  const width = Math.min(MENU_WIDTH, area.width)
  return {
    x: clamp(cursor.x, area.x, area.x + area.width - width),
    y: clamp(cursor.y, area.y, area.y + area.height - height),
    width,
    height,
  }
}

/** 角色短按右键：用 Electron 的 DIP 坐标把菜单固定在点击处。 */
async function openContextMenu(window, point) {
  if (quitting || window.isDestroyed()) return false
  closeContextMenu()
  const bounds = window.getContentBounds()
  const cursor = Number.isFinite(point?.x) && Number.isFinite(point?.y)
    ? { x: bounds.x + Math.round(clamp(point.x, 0, bounds.width - 1)), y: bounds.y + Math.round(clamp(point.y, 0, bounds.height - 1)) }
    : screen.getCursorScreenPoint()
  const { workArea } = screen.getDisplayNearestPoint(cursor)
  const popup = new BrowserWindow({
    ...popupBounds(cursor, workArea, workArea.height),
    parent: window,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      session: getMenuSession(),
      preload: path.join(__dirname, 'menu-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
      devTools: false,
    },
  })
  contextMenu = { popup, cursor, workArea }
  if (config.alwaysOnTop !== false) popup.setAlwaysOnTop(true, 'screen-saver')
  const close = () => { if (!popup.isDestroyed()) popup.destroy() }
  const cancelWhileLoading = () => { if (!popup.isVisible()) close() }
  const startupTimer = setTimeout(() => {
    log('warn', '桌面菜单启动超时')
    close()
  }, 5000)
  window.on('blur', cancelWhileLoading)
  popup.once('show', () => clearTimeout(startupTimer))
  popup.on('blur', close)
  popup.on('closed', () => {
    clearTimeout(startupTimer)
    window.removeListener('blur', cancelWhileLoading)
    if (contextMenu?.popup === popup) contextMenu = null
  })
  const contents = popup.webContents
  contents.on('will-navigate', (event) => event.preventDefault())
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('render-process-gone', close)
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault()
      close()
    }
  })
  try {
    await popup.loadURL(MENU_URL)
    return !popup.isDestroyed()
  } catch (error) {
    if (!popup.isDestroyed()) {
      close()
      log('warn', '桌面菜单打开失败', error.message)
    }
    return false
  }
}

/** 切换整窗穿透（调试用，正常靠页面 Alpha 命中自动切换）。 */
function toggleInteractive() {
  if (!win || win.isDestroyed()) return
  interactive = !interactive
  // 同上：保持接收鼠标，保证面板/拖动/点击稳定
  win.setIgnoreMouseEvents(false, { forward: true })
  refreshTrayMenu()
}

/**
 * 退出。
 * @param {{ userQuit?: boolean, reason?: string }} options 选项。
 */
async function quitApp(options = {}) {
  if (quitting) return
  quitting = true
  dragSession = null
  persistBounds()
  closeContextMenu()
  userQuit = options.userQuit === true
  log('info', '退出', options.reason || '')
  clearInterval(heartbeatTimer)
  clearInterval(healthTimer)
  if (smokeTimer) clearTimeout(smokeTimer)
  if (tray) {
    tray.destroy()
    tray = null
  }

  // 用户从托盘/窗口退出时先通知 Host，让它清理 renderer/runtime。
  // Host 主动卸载时走 pet:shutdown，不回调 /pet/quit，避免双向递归。
  if (userQuit) {
    try {
      await post('/pet/quit', { reason: options.reason || 'user' })
    } catch (error) {
      log('warn', '通知 Host 用户退出失败，直接关闭 Electron', error.message)
    }
  }
  app.quit()
}

/** 烟测收尾：截图 + 报告。 */
async function finishSmoke(reason) {
  if (!SMOKE_DIR) return
  if (smokeTimer) {
    clearTimeout(smokeTimer)
    smokeTimer = null
  }
  try {
    fs.mkdirSync(SMOKE_DIR, { recursive: true })
    const image = await win.webContents.capturePage()
    fs.writeFileSync(path.join(SMOKE_DIR, 'window.png'), image.toPNG())
    fs.writeFileSync(path.join(SMOKE_DIR, 'smoke.json'), JSON.stringify({
      reason,
      at: new Date().toISOString(),
      bounds: win.getBounds(),
      firstFrameAt,
      config,
      lastState: lastState,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
    }, null, 2))
    log('info', '烟测截图已保存', SMOKE_DIR)
  } catch (error) {
    log('error', '烟测失败', error.message)
  }
  void quitApp({ userQuit: true, reason: 'smoke' })
}

// —— IPC ——
ipcMain.handle('pet:boot', () => ({
  config,
  layout: { ...DESKTOP_LAYOUT, top: bubbleSpace },
  scale: config.scale,
  smoke: !!SMOKE_DIR,
  platform: process.platform,
  electron: process.versions.electron,
}))

ipcMain.handle('pet:set-interactive', (_event, value) => {
  if (!win || win.isDestroyed()) return false
  const next = !!value
  if (next === interactive) return interactive
  interactive = next
  win.setIgnoreMouseEvents(config.clickThrough !== false && !interactive, { forward: true })
  refreshTrayMenu()
  return interactive
})

ipcMain.handle('pet:begin-drag', () => {
  if (!win || win.isDestroyed() || locked) return false
  // screen.getCursorScreenPoint 与 BrowserWindow.getBounds 都使用 Electron DIP，
  // 不使用 DOM MouseEvent.screenX，避免高 DPI 下坐标单位不一致。
  dragSession = {
    cursor: screen.getCursorScreenPoint(),
    bounds: win.getBounds(),
  }
  return true
})

ipcMain.handle('pet:drag-to', () => {
  if (!win || win.isDestroyed() || !dragSession || locked) return false
  const cursor = screen.getCursorScreenPoint()
  const dx = cursor.x - dragSession.cursor.x
  const dy = cursor.y - dragSession.cursor.y
  moveWindow(dragSession.bounds, dx, dy)
  return true
})

ipcMain.handle('pet:end-drag', () => {
  if (!dragSession) return false
  dragSession = null
  finishGeometryChange()
  return true
})

function moveWindow(bounds, dx, dy) {
  const target = clampToDisplay({ ...bounds, x: Math.round(bounds.x + dx), y: Math.round(bounds.y + dy) })
  // Electron 的 setPosition 内部重新读取 GetSize 后调用 SetBounds。固定使用拖动
  // 开始时的宽高，避免下一次鼠标移动把上一次的 DPI 取整误差当成新的尺寸。
  const [x, y] = win.getPosition()
  if (x !== target.x || y !== target.y) {
    win.setBounds(target, false)
  }
}

ipcMain.handle('pet:set-position', (_event, position) => {
  if (!win || win.isDestroyed() || !position) return false
  moveWindow(win.getBounds(), position.dx || 0, position.dy || 0)
  return true
})

ipcMain.handle('pet:resize', (_event, size) => {
  const resized = resizeCharacter(size?.width, size?.height)
  if (resized && size?.finished !== false) finishGeometryChange()
  return resized
})

ipcMain.handle('pet:bubble-space', (_event, requested) => {
  if (!win || win.isDestroyed() || dragSession || !Number.isFinite(requested)) return bubbleSpace
  const bounds = clampToDisplay(win.getBounds())
  const display = screen.getDisplayMatching(bounds)
  const character = characterBounds(bounds)
  // 只向上扩展透明区。边界对齐到 4 DIP，避免 Windows 高 DPI 把角色抖动一个像素。
  const available = Math.floor((character.y - display.workArea.y) / 4) * 4
  const limit = clamp(available, DESKTOP_LAYOUT.minTop, DESKTOP_LAYOUT.maxTop)
  const next = clamp(Math.ceil(requested / 4) * 4, DESKTOP_LAYOUT.minTop, limit)
  if (next !== bubbleSpace) {
    bubbleSpace = next
    win.setBounds(clampToDisplay(paddedBounds(character), display))
  }
  return bubbleSpace
})

ipcMain.handle('pet:input', async (_event, payload) => {
  lastState = { ...(lastState || {}), lastInput: payload }
  try {
    await post('/pet/input', payload)
    return true
  } catch {
    return false
  }
})

ipcMain.handle('pet:first-frame', (_event, info) => {
  if (!firstFrameAt) {
    firstFrameAt = Date.now()
    log('info', '首帧已到达', info)
  }
  if (SMOKE_DIR) setTimeout(() => finishSmoke('first-frame'), 800)
  return true
})

ipcMain.handle('pet:quit', async () => {
  await quitApp({ userQuit: true, reason: 'ui' })
  return true
})

ipcMain.handle('pet:shutdown', () => {
  void quitApp({ userQuit: false, reason: 'host-stop' })
  return true
})

ipcMain.handle('pet:log', (_event, entry) => {
  log(entry?.level || 'info', '[ui]', entry?.line || '')
  return true
})

function isMainFrame(event, window) {
  return !!window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame
}

ipcMain.handle('pet:menu', (event, point) => {
  if (!isMainFrame(event, win)) return false
  return openContextMenu(win, point)
})

ipcMain.on('pet:close-menu', (event) => {
  if (isMainFrame(event, win)) closeContextMenu()
})

function isMenuSender(event) {
  return isMainFrame(event, contextMenu?.popup) && event.senderFrame.url === MENU_URL
}

ipcMain.handle('pet-menu:state', (event) => {
  if (isMenuSender(event)) return getContextMenuState()
  return null
})

ipcMain.handle('pet-menu:size', (event, percent) => {
  if (!isMenuSender(event) || !Number.isInteger(percent) || percent < MIN_SIZE_PERCENT || percent > MAX_SIZE_PERCENT) return false
  if (!setHeightRatio(percent / 100)) return false
  return { windowPercent: windowSizePercent() }
})

ipcMain.handle('pet-menu:presentation', (event, patch) => {
  if (!isMenuSender(event)) return false
  return updateMenuPresentation(patch)
})

ipcMain.handle('pet-menu:appearance', (event, patch) => {
  if (!isMenuSender(event)) return false
  return updateMenuAppearance(patch)
})

ipcMain.handle('pet-menu:action', (event, id) => {
  if (!isMenuSender(event)) return false
  const action = menuActions().find((action) => action.id === id)
  return action ? action.run() : false
})

ipcMain.handle('pet-menu:fit', (event, requestedHeight) => {
  if (!isMenuSender(event) || !Number.isFinite(requestedHeight)) return false
  const { popup, cursor, workArea } = contextMenu
  const height = clamp(Math.ceil(requestedHeight), Math.min(48, workArea.height), workArea.height)
  const previous = popup.getBounds()
  const next = popupBounds(cursor, workArea, height)
  if (Object.keys(next).some((key) => next[key] !== previous[key])) popup.setBounds(next, false)
  if (!popup.isVisible()) popup.show()
  return true
})

ipcMain.on('pet-menu:close', (event) => {
  if (isMenuSender(event)) closeContextMenu()
})

// —— 应用启动 ——
if (!app.requestSingleInstanceLock()) {
  log('warn', '已经有一个桌宠窗口在跑，这次启动直接退出')
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) win.showInactive()
  })

  app.on('window-all-closed', () => {
    if (!quitting) void quitApp({ userQuit: true, reason: 'all-closed' })
  })

  app.on('before-quit', () => {
    quitting = true
    clearInterval(heartbeatTimer)
    clearInterval(healthTimer)
  })

  // 透明无边框窗口在 Windows 上开硬件加速容易出现整窗闪烁，关掉更稳（画面本身走帧流，不受影响）
app.disableHardwareAcceleration()

app.whenReady().then(async () => {
    app.setAppUserModelId('local.deepfish.desktop.pet')
    try {
      await handshake()
    } catch (error) {
      log('error', '握手失败', `${controlUrl} -> ${error.message}`)
      // 可能是旧 Host 刚退出、新 Host 还没写好 control.json：等一下再试
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        try {
          await handshake()
          break
        } catch {
          if (await reattach()) break
        }
      }
      if (!uiUrl) {
        log('error', '一直连不上 Host，退出')
        void quitApp({ userQuit: false, reason: 'no-host' })
        return
      }
    }
    try {
      await createWindow()
      buildTray()
      startHeartbeat()
      startLeaseWatch()
    } catch (error) {
      log('error', '建窗口失败', error.message)
      void quitApp({ userQuit: false, reason: 'window-failed' })
    }
  })
}

process.on('uncaughtException', (error) => {
  log('error', '未捕获异常', error.message)
})
process.on('unhandledRejection', (reason) => {
  log('error', '未处理的 Promise', String(reason))
})
