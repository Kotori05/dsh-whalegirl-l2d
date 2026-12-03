'use strict'
/**
 * 窗口几何的清洗与恢复。
 *
 * 为什么单独抽出来：`window-state.json` 是用户可改、也可能残留旧机器坐标的文件。
 * 拔掉副屏后，上次保存的 x/y 可能落在不存在的显示器上——直接用它开窗，她就「消失」了。
 * 这里把它规整到某块真实显示器里，并保留锁定状态。
 */

/** 最小可用尺寸。 */
const MIN_WIDTH = 120
const MIN_HEIGHT = 160

/**
 * 判断一个矩形和显示器区域的重叠面积。
 * @param {{x:number,y:number,width:number,height:number}} a 矩形。
 * @param {{x:number,y:number,width:number,height:number}} b 区域。
 * @returns {number} 重叠像素面积。
 */
function overlapArea(a, b) {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (right <= left || bottom <= top) return 0
  return (right - left) * (bottom - top)
}

/**
 * 把保存的窗口状态规整成可用的 { bounds, locked }。
 * @param {unknown} saved 读到的 JSON（可能为 null / 坏数据）。
 * @param {Array<{x:number,y:number,width:number,height:number}>} workAreas 各显示器的可用区域。
 * @param {{x:number,y:number,width:number,height:number}} fallback 没有可用数据时的位置。
 * @returns {{ bounds: {x:number,y:number,width:number,height:number}, locked: boolean }} 规整结果。
 */
function sanitizeWindowState(saved, workAreas, fallback) {
  const areas = Array.isArray(workAreas) && workAreas.length ? workAreas : [fallback]
  const locked = !!(saved && typeof saved === 'object' && saved.locked === true)
  if (!saved || typeof saved !== 'object') return { bounds: { ...fallback }, locked }

  const width = Math.round(Number(saved.width))
  const height = Math.round(Number(saved.height))
  const x = Math.round(Number(saved.x))
  const y = Math.round(Number(saved.y))
  if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(x) || !Number.isFinite(y)) {
    return { bounds: { ...fallback }, locked }
  }

  const size = {
    width: Math.max(MIN_WIDTH, width),
    height: Math.max(MIN_HEIGHT, height),
  }
  const candidate = { x, y, ...size }

  // 和哪块屏重叠最多就留在哪块屏；一块都不沾就退回主屏
  let best = null
  let bestArea = 0
  for (const area of areas) {
    const area_ = { ...area }
    const overlap = overlapArea(candidate, area_)
    if (overlap > bestArea) {
      bestArea = overlap
      best = area_
    }
  }
  const area = best ?? areas[0]
  const clamped = {
    width: Math.min(size.width, Math.round(area.width)),
    height: Math.min(size.height, Math.round(area.height)),
  }
  // 至少留一半在屏内，别让她整只飘到看不见的地方
  clamped.x = Math.min(
    Math.max(candidate.x, area.x - Math.round(clamped.width * 0.5)),
    area.x + Math.round(area.width) - Math.round(clamped.width * 0.5),
  )
  clamped.y = Math.min(
    Math.max(candidate.y, area.y),
    area.y + Math.round(area.height) - Math.round(clamped.height * 0.25),
  )
  return { bounds: clamped, locked }
}

module.exports = { sanitizeWindowState, overlapArea, MIN_WIDTH, MIN_HEIGHT }
