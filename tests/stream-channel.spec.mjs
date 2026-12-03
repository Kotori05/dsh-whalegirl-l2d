/**
 * 运行时 ⇄ Host 通道测试（TCP 回环 + 随机 token）。
 *
 * 这条通道是 headless 运行时把帧和气泡送出来的唯一路径，必须验证：
 *   · token 不对的连接被立刻断开（不能被本机别的进程假冒）；
 *   · token 对了以后，L2DF 帧能进 FrameHub；
 *   · JSON 事件能变成 UI 事件（气泡/显隐）。
 */
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { test } from 'node:test'
import { FrameHub } from '../src/frame-hub.js'
import { RuntimeSupervisor } from '../src/runtime-supervisor.js'
import { encodeFrame } from '../src/l2df.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 造一个只够测通道的 supervisor。 */
function makeSupervisor() {
  const hub = new FrameHub()
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({ fps: 60, scale: 1, shape: 'small', startHidden: true, hostLeaseTimeoutMs: 90000 }),
    dirs: { lease: '', deepfish: '' },
    pluginRoot: '.',
    pluginDesktopDir: '.',
    log: silentLog,
    frameHub: hub,
    server: null,
    backend: null,
  })
  return { supervisor, hub }
}

/** 连到 channel 的地址（tcp://token@host:port）。 */
function dial(url) {
  const parsed = new URL(url)
  const port = Number(parsed.port)
  const token = decodeURIComponent(parsed.username)
  const socket = connect(port, '127.0.0.1')
  return { socket, token, port }
}

/** 等 socket 连上。 */
function connected(socket) {
  return new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
}

test('帧通道：token 正确时 L2DF 帧进 FrameHub', async () => {
  const { supervisor, hub } = makeSupervisor()
  const channel = await supervisor.openStream('frames')
  const { socket, token } = dial(channel.url)
  await connected(socket)
  socket.write(JSON.stringify({ token }) + '\n')
  await new Promise((resolve) => setTimeout(resolve, 50))
  socket.write(encodeFrame(2, 2, Buffer.alloc(16, 3)))
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(hub.stats().published, 1)
  assert.deepEqual(hub.stats().size, { width: 2, height: 2 })
  socket.destroy()
  channel.close()
  await supervisor.dispose()
})

test('帧通道：token 不对就断开，一帧也不收', async () => {
  const { supervisor, hub } = makeSupervisor()
  const channel = await supervisor.openStream('frames')
  const { socket } = dial(channel.url)
  await connected(socket)
  let closed = false
  socket.on('close', () => {
    closed = true
  })
  socket.write(JSON.stringify({ token: 'not-the-token' }) + '\n')
  socket.write(encodeFrame(2, 2, Buffer.alloc(16, 9)))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(closed, true, 'token 不对的连接应该被断开')
  assert.equal(hub.stats().published, 0)
  socket.destroy()
  channel.close()
  await supervisor.dispose()
})

test('事件通道：气泡/显隐事件变成 UI 事件', async () => {
  const { supervisor } = makeSupervisor()
  const channel = await supervisor.openStream('events')
  const seen = []
  supervisor.on('ui-event', (event) => seen.push(event))
  const { socket, token } = dial(channel.url)
  await connected(socket)
  socket.write(JSON.stringify({ token }) + '\n')
  socket.write(JSON.stringify({ type: 'bubble', kind: 'speech', text: '你好' }) + '\n')
  socket.write(JSON.stringify({ type: 'visible', value: false }) + '\n')
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.deepEqual(seen[0], { type: 'bubble', text: '你好' })
  assert.deepEqual(seen[1], { type: 'visible', value: false })
  socket.destroy()
  channel.close()
  await supervisor.dispose()
})

test('事件通道：超长未认证数据会被断开', async () => {
  const { supervisor } = makeSupervisor()
  const channel = await supervisor.openStream('events')
  const { socket } = dial(channel.url)
  await connected(socket)
  let closed = false
  socket.on('close', () => {
    closed = true
  })
  socket.write('x'.repeat(9000))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(closed, true)
  socket.destroy()
  channel.close()
  await supervisor.dispose()
})

test('通道地址里不带 token 的诊断字段是安全的', async () => {
  const { supervisor } = makeSupervisor()
  const channel = await supervisor.openStream('frames')
  assert.match(channel.safeUrl, /^tcp:\/\/127\.0\.0\.1:\d+$/)
  assert.match(channel.url, /^tcp:\/\/[0-9a-f]{32}@127\.0\.0\.1:\d+$/)
  channel.close()
  await supervisor.dispose()
})
