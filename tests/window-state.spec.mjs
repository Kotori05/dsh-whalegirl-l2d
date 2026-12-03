/** 窗口几何清洗：坏文件、越界坐标、锁定状态。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import state from '../src/window-state.cjs'

const { sanitizeWindowState } = state
const MAIN = { x: 0, y: 0, width: 1920, height: 1040 }
const FALLBACK = { x: 1400, y: 400, width: 340, height: 620 }

test('没有存档就用默认位置', () => {
  const { bounds, locked } = sanitizeWindowState(null, [MAIN], FALLBACK)
  assert.deepEqual(bounds, FALLBACK)
  assert.equal(locked, false)
})

test('坏数据（字符串/缺字段/NaN）也退回默认', () => {
  for (const bad of ['x', {}, { x: 1, y: 'a', width: 300, height: 500 }, { x: NaN, y: 0, width: 340, height: 620 }]) {
    const { bounds } = sanitizeWindowState(bad, [MAIN], FALLBACK)
    assert.deepEqual(bounds, FALLBACK, JSON.stringify(bad))
  }
})

test('正常存档原样恢复，锁定状态保留', () => {
  const saved = { x: 100, y: 200, width: 300, height: 500, locked: true }
  const { bounds, locked } = sanitizeWindowState(saved, [MAIN], FALLBACK)
  assert.deepEqual(bounds, { x: 100, y: 200, width: 300, height: 500 })
  assert.equal(locked, true)
})

test('拔掉副屏后：旧坐标拉回主屏可见范围', () => {
  const saved = { x: 3000, y: 200, width: 340, height: 620 }
  const { bounds } = sanitizeWindowState(saved, [MAIN], FALLBACK)
  assert.ok(bounds.x < MAIN.width, `x=${bounds.x} 应该被拉回屏内`)
  assert.ok(bounds.y >= MAIN.y)
})

test('比屏幕还大时按屏幕裁剪，且不小于最小值', () => {
  const saved = { x: 0, y: 0, width: 99999, height: 99999 }
  const { bounds } = sanitizeWindowState(saved, [MAIN], FALLBACK)
  assert.ok(bounds.width <= MAIN.width)
  assert.ok(bounds.height <= MAIN.height)
  const tiny = sanitizeWindowState({ x: 10, y: 10, width: 1, height: 1 }, [MAIN], FALLBACK)
  assert.equal(tiny.bounds.width, 120)
  assert.equal(tiny.bounds.height, 160)
})

test('副屏存档留在副屏（重叠最多的那块）', () => {
  const second = { x: 1920, y: 0, width: 1080, height: 1040 }
  const saved = { x: 2000, y: 100, width: 300, height: 500 }
  const { bounds } = sanitizeWindowState(saved, [MAIN, second], FALLBACK)
  assert.ok(bounds.x >= second.x)
})
