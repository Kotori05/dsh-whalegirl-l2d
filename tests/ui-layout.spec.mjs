import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chooseBubblePlacement, clampPopupPosition } from '../ui/layout.js'

test('clampPopupPosition keeps a panel reachable in a tiny viewport', () => {
  assert.deepEqual(
    clampPopupPosition(180, 240, 232, 280, 160, 200, 4),
    { left: 4, top: 4 },
  )
})

test('chooseBubblePlacement avoids a dense opaque head area', () => {
  const width = 120
  const height = 100
  const pixels = new Uint8Array(width * height * 4)
  // Character head occupies the top-center. Side/top-left is transparent.
  for (let y = 0; y < 42; y += 1) {
    for (let x = 38; x < 82; x += 1) pixels[(y * width + x) * 4 + 3] = 255
  }
  const placement = chooseBubblePlacement({
    viewportWidth: width,
    viewportHeight: height,
    bubbleWidth: 42,
    bubbleHeight: 22,
    frame: { width, height, pixels },
    canvasRect: { left: 0, top: 0, width, height },
  })
  assert.notEqual(placement.tail, 'bottom', '不应优先把气泡放在头顶正上方并覆盖头部')
  assert.ok(placement.left <= 8 || placement.left >= width - 42 - 8)
})

test('chooseBubblePlacement avoids an open settings panel', () => {
  const placement = chooseBubblePlacement({
    viewportWidth: 300,
    viewportHeight: 240,
    bubbleWidth: 120,
    bubbleHeight: 48,
    avoidRects: [{ left: 170, top: 4, right: 296, bottom: 120 }],
  })
  const bubbleRect = {
    left: placement.left,
    top: placement.top,
    right: placement.left + placement.width,
    bottom: placement.top + placement.height,
  }
  const overlaps = bubbleRect.left < 296 && bubbleRect.right > 170 &&
    bubbleRect.top < 120 && bubbleRect.bottom > 4
  assert.equal(overlaps, false)
})
