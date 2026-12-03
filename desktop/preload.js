'use strict'
/**
 * Preload：唯一的安全边界（任务书 §7.2）。
 *
 * 只暴露类型化的最小 API：没有原始 `ipcRenderer`、没有文件系统、没有命令执行、
 * 没有任意路径。页面要做的一切（切穿透、挪窗口、上报交互、记日志、退出）都
 * 必须经过这里的具名方法。
 *
 * 注意：BrowserWindow 用 `sandbox: true`，所以 preload 必须是 CommonJS，且只
 * 能 require('electron')。
 */
const { contextBridge, ipcRenderer } = require('electron')

/** 页面能发的交互动作白名单。 */
const INPUT_ACTIONS = new Set(['tap', 'stroke', 'drag', 'hover', 'leave', 'menu'])
/** 页面能上报的日志级别。 */
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error'])

/**
 * 清洗一次交互上报：只留认识的字段，数值夹到合理范围。
 * @param {any} payload 原始负载。
 * @returns {any | null} 清洗后的负载。
 */
function cleanInput(payload) {
  if (!payload || typeof payload !== 'object') return null
  const action = typeof payload.action === 'string' ? payload.action : ''
  if (!INPUT_ACTIONS.has(action)) return null
  const zone = typeof payload.zone === 'string' ? payload.zone.slice(0, 24) : undefined
  const number = (value, min, max) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return undefined
    return Math.min(max, Math.max(min, parsed))
  }
  return {
    action,
    zone,
    x: number(payload.x, 0, 1),
    y: number(payload.y, 0, 1),
    dx: number(payload.dx, -4000, 4000),
    dy: number(payload.dy, -4000, 4000),
    progress: number(payload.progress, 0, 60),
    done: payload.done === true ? true : undefined,
    at: Date.now(),
  }
}

contextBridge.exposeInMainWorld('petAPI', {
  boot: () => ipcRenderer.invoke('pet:boot'),
  setInteractive: (value) => ipcRenderer.invoke('pet:set-interactive', !!value),
  beginDrag: () => ipcRenderer.invoke('pet:begin-drag'),
  dragTo: () => ipcRenderer.invoke('pet:drag-to'),
  endDrag: () => ipcRenderer.invoke('pet:end-drag'),
  moveBy: (dx, dy) => ipcRenderer.invoke('pet:set-position', { dx: Number(dx) || 0, dy: Number(dy) || 0 }),
  resize: (width, height, finished = true) => ipcRenderer.invoke('pet:resize', {
    width: Number(width), height: Number(height), finished: finished === true,
  }),
  openContextMenu: (x, y) => ipcRenderer.invoke('pet:menu', { x: Number(x), y: Number(y) }),
  closeContextMenu: () => ipcRenderer.send('pet:close-menu'),
  reserveBubbleSpace: (height) => ipcRenderer.invoke('pet:bubble-space', Number(height)),
  input: (payload) => ipcRenderer.invoke('pet:input', cleanInput(payload)),
  firstFrame: (info) => ipcRenderer.invoke('pet:first-frame', info && typeof info === 'object'
    ? { width: Number(info.width) || 0, height: Number(info.height) || 0 }
    : {}),
  log: (level, line) => ipcRenderer.invoke('pet:log', {
    level: LOG_LEVELS.has(level) ? level : 'info',
    line: String(line ?? '').slice(0, 500),
  }),
  quit: () => ipcRenderer.invoke('pet:quit'),
  /** Host 主动关闭窗口专用，不会再反向通知 Host，避免退出回调环。 */
  shutdown: () => ipcRenderer.invoke('pet:shutdown'),
})
