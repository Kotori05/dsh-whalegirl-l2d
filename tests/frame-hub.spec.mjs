/**
 * 帧中枢测试：只保留最新帧、慢消费者跳帧、暂停/恢复、订阅清理。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FrameHub } from '../src/frame-hub.js'

/** 造一帧。 */
function frame(value, width = 2, height = 2) {
  const pixels = Buffer.alloc(width * height * 4, value)
  return { width, height, pixels }
}

test('只保留最新一帧', () => {
  const hub = new FrameHub()
  hub.publish(frame(1))
  hub.publish(frame(2))
  assert.equal(hub.latest.pixels[0], 2)
  assert.equal(hub.published, 2)
})

test('新订阅者立刻拿到当前帧', () => {
  const hub = new FrameHub()
  hub.publish(frame(9))
  const seen = []
  hub.subscribe({ write: (item) => seen.push(item.pixels[0]) })
  assert.deepEqual(seen, [9])
})

test('消费者写不动时进入 blocked，resume 时补最新帧（不堆积）', () => {
  const hub = new FrameHub()
  const seen = []
  let accept = false
  const handle = hub.subscribe({
    write: (item) => {
      seen.push(item.pixels[0])
      return accept
    },
  })
  assert.deepEqual(seen, [], '订阅时还没有帧')
  hub.publish(frame(1))
  hub.publish(frame(2))
  hub.publish(frame(3))
  assert.deepEqual(seen, [1], '第一次写返回 false 之后就不再投递')
  accept = true
  hub.publish(frame(4)) // blocked 状态仍然跳过
  assert.deepEqual(seen, [1])
  handle.resume()
  assert.deepEqual(seen, [1, 4], 'resume 只补最新一帧')
})

test('订阅时没有帧就什么都不发', () => {
  const hub = new FrameHub()
  const seen = []
  hub.subscribe({ write: (item) => seen.push(item) })
  assert.deepEqual(seen, [])
})

test('暂停时不投递，恢复时补一帧', () => {
  const hub = new FrameHub()
  const seen = []
  hub.setPaused(true)
  hub.subscribe({ write: (item) => seen.push(item.pixels[0]) })
  hub.publish(frame(5))
  assert.deepEqual(seen, [])
  hub.setPaused(false)
  assert.deepEqual(seen, [5])
})

test('抛错的订阅者会被摘掉，不影响其它订阅者', () => {
  const hub = new FrameHub()
  const seen = []
  let throwOnce = true
  hub.subscribe({
    write: () => {
      if (throwOnce) {
        throwOnce = false
        throw new Error('boom')
      }
      return true
    },
  })
  hub.subscribe({ write: (item) => seen.push(item.pixels[0]) })
  hub.publish(frame(7))
  hub.publish(frame(8))
  assert.deepEqual(seen, [7, 8])
  assert.equal(hub.subscribers.size, 1)
})

test('取消订阅后不再收到帧', () => {
  const hub = new FrameHub()
  const seen = []
  const handle = hub.subscribe({ write: (item) => seen.push(item.pixels[0]) })
  hub.publish(frame(1))
  handle.unsubscribe()
  hub.publish(frame(2))
  assert.deepEqual(seen, [1])
})

test('统计信息反映真实情况', () => {
  const hub = new FrameHub()
  hub.publish(frame(1, 4, 4))
  const stats = hub.stats()
  assert.equal(stats.published, 1)
  assert.deepEqual(stats.size, { width: 4, height: 4 })
  assert.ok(stats.firstFrameAt)
})
