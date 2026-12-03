/**
 * DeepFish UI layout primitives.
 *
 * Kept independent from Electron so the same UI can be embedded by a future
 * DSH Client surface without importing desktop-only APIs.
 */

export function clampPopupPosition(x, y, width, height, viewportWidth, viewportHeight, margin = 4) {
  const maxLeft = Math.max(margin, viewportWidth - width - margin)
  const maxTop = Math.max(margin, viewportHeight - height - margin)
  return {
    left: Math.round(Math.min(maxLeft, Math.max(margin, Number(x) || 0))),
    top: Math.round(Math.min(maxTop, Math.max(margin, Number(y) || 0))),
  }
}

function intersectionArea(a, b) {
  const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
  const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
  return width * height
}

/**
 * Choose a speech-bubble position that overlaps the fewest opaque Live2D pixels.
 * `frame` is the latest L2DF frame; `canvasRect` maps its pixels to CSS pixels.
 */
export function chooseBubblePlacement({
  viewportWidth,
  viewportHeight,
  bubbleWidth,
  bubbleHeight,
  frame = null,
  canvasRect = null,
  avoidRects = [],
  margin = 8,
  alphaThreshold = 20,
}) {
  const vw = Math.max(1, Number(viewportWidth) || 1)
  const vh = Math.max(1, Number(viewportHeight) || 1)
  const width = Math.min(Math.max(1, Number(bubbleWidth) || 1), Math.max(1, vw - margin * 2))
  const height = Math.min(Math.max(1, Number(bubbleHeight) || 1), Math.max(1, vh - margin * 2))
  const midY = Math.max(margin, Math.round((vh - height) / 2))
  const bottom = Math.max(margin, vh - height - margin)
  const right = Math.max(margin, vw - width - margin)
  const center = Math.max(margin, Math.round((vw - width) / 2))

  const raw = [
    { left: center, top: margin, tail: 'bottom', bias: 0 },
    { left: margin, top: margin, tail: 'right', bias: 0.015 },
    { left: right, top: margin, tail: 'left', bias: 0.015 },
    { left: margin, top: midY, tail: 'right', bias: 0.025 },
    { left: right, top: midY, tail: 'left', bias: 0.025 },
    { left: margin, top: bottom, tail: 'right', bias: 0.04 },
    { left: right, top: bottom, tail: 'left', bias: 0.04 },
    { left: center, top: bottom, tail: 'top', bias: 0.05 },
  ]

  const candidates = raw.map((item) => {
    const position = clampPopupPosition(item.left, item.top, width, height, vw, vh, margin)
    return {
      ...position,
      width,
      height,
      tail: item.tail,
      bias: item.bias,
      rect: {
        left: position.left,
        top: position.top,
        right: position.left + width,
        bottom: position.top + height,
      },
    }
  })

  const scoreOpaque = (rect) => {
    if (!frame?.pixels || !frame.width || !frame.height || !canvasRect?.width || !canvasRect?.height) return 0
    const x0 = Math.max(0, Math.floor((rect.left - canvasRect.left) / canvasRect.width * frame.width))
    const y0 = Math.max(0, Math.floor((rect.top - canvasRect.top) / canvasRect.height * frame.height))
    const x1 = Math.min(frame.width, Math.ceil((rect.right - canvasRect.left) / canvasRect.width * frame.width))
    const y1 = Math.min(frame.height, Math.ceil((rect.bottom - canvasRect.top) / canvasRect.height * frame.height))
    if (x1 <= x0 || y1 <= y0) return 0

    const stepX = Math.max(2, Math.floor((x1 - x0) / 36))
    const stepY = Math.max(2, Math.floor((y1 - y0) / 24))
    let occupied = 0
    let samples = 0
    for (let y = y0; y < y1; y += stepY) {
      for (let x = x0; x < x1; x += stepX) {
        const alpha = frame.pixels[(y * frame.width + x) * 4 + 3] || 0
        samples += 1
        if (alpha >= alphaThreshold) occupied += y / frame.height < 0.48 ? 1.5 : 1
      }
    }
    return samples ? occupied / samples : 0
  }

  for (const candidate of candidates) {
    let score = scoreOpaque(candidate.rect) + candidate.bias
    for (const avoid of avoidRects) {
      if (!avoid) continue
      const rect = {
        left: Number(avoid.left) || 0,
        top: Number(avoid.top) || 0,
        right: Number(avoid.right) || 0,
        bottom: Number(avoid.bottom) || 0,
      }
      score += intersectionArea(candidate.rect, rect) / Math.max(1, width * height) * 4
    }
    candidate.score = score
  }

  candidates.sort((a, b) => a.score - b.score)
  const best = candidates[0]
  return { left: best.left, top: best.top, width, height, tail: best.tail, score: best.score }
}
