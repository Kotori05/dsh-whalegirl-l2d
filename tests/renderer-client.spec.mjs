/**
 * 渲染器客户端测试。
 *
 * 两条路径都要覆盖：
 *  1. **进程内假渲染器**（注入 spawn）：验证帧解析、就绪判据、命令下发、
 *     退出/故障回调。开发沙箱禁止带管道的 spawn，所以必须能注入。
 *  2. **真进程 + 文件输出**：把 `tests/fixtures/fake-renderer.mjs` 当成真正的
 *     l2d-render.exe 跑一遍（stdio 用 ignore，受限制的环境也能跑），再用
 *     同一个 FrameParser 解析它写出的字节——跨进程证明协议一致。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FrameParser, encodeFrame } from '../src/l2df.js'
import { RendererClient } from '../src/renderer-client.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 造一个假 ChildProcess：stdout/stderr 是 PassThrough，stdin 收集命令。 */
function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.commands = []
  child.stdin = new PassThrough()
  child.stdin.on('data', (chunk) => child.commands.push(...chunk.toString('utf8').split('\n').filter(Boolean)))
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.emit('exit', null, 'SIGKILL')
  }
  return child
}

test('进程内假渲染器：帧、就绪、命令、退出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepfish-r-'))
  const model = join(dir, 'model3.json')
  writeFileSync(model, '{}')
  const exe = join(dir, 'l2d-render.exe')
  writeFileSync(exe, '')
  const child = fakeChild()
  const client = new RendererClient({
    log: silentLog,
    cacheDir: join(dir, 'cache'),
    readyFrames: 3,
    spawnImpl: () => child,
  })
  const frames = []
  let ready = false
  client.on('frame', (frame) => frames.push(frame))
  client.on('ready', () => {
    ready = true
  })
  const started = client.start({ exe, model, width: 4, height: 3, fps: 30, texScale: 0.5 })
  assert.equal(started.ok, true)
  for (let index = 0; index < 3; index += 1) {
    child.stdout.write(encodeFrame(4, 3, Buffer.alloc(48, index)))
  }
  assert.equal(frames.length, 3)
  assert.equal(frames[0].width, 4)
  assert.equal(ready, true, '出够帧数就应该 ready')
  assert.equal(client.send('exp 黑框眼镜 1'), true)
  assert.equal(client.send('quit'), true)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(child.commands.slice(0, 2), ['exp 黑框眼镜 1', 'quit'])
  await client.stop('test')
  rmSync(dir, { recursive: true, force: true })
})

test('渲染器不存在时给出明确原因', () => {
  const client = new RendererClient({ log: silentLog, cacheDir: tmpdir(), spawnImpl: () => { throw new Error('不该调用') } })
  const result = client.start({ exe: join(tmpdir(), '根本没有这个文件.exe'), model: 'x', width: 2, height: 2, fps: 30 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /找不到渲染器/)
})

test('模型不存在时给出明确原因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepfish-r2-'))
  const exe = join(dir, 'l2d-render.exe')
  writeFileSync(exe, '')
  const client = new RendererClient({ log: silentLog, cacheDir: dir, spawnImpl: () => { throw new Error('不该调用') } })
  const result = client.start({ exe, model: join(dir, '没有模型.json'), width: 2, height: 2, fps: 30 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /找不到模型/)
  rmSync(dir, { recursive: true, force: true })
})

test('帧头坏了会触发 fault 并停止', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepfish-r3-'))
  const model = join(dir, 'm.json')
  const exe = join(dir, 'l2d-render.exe')
  writeFileSync(model, '{}')
  writeFileSync(exe, '')
  const child = fakeChild()
  const client = new RendererClient({ log: silentLog, cacheDir: dir, spawnImpl: () => child })
  const faults = []
  client.on('fault', (message) => faults.push(message))
  client.start({ exe, model, width: 2, height: 2, fps: 30 })
  const bad = Buffer.alloc(16)
  bad.writeInt32LE(0x0deadbee, 0)
  child.stdout.write(bad)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(faults.length, 1)
  assert.match(faults[0], /帧头不对/)
  rmSync(dir, { recursive: true, force: true })
})

test('跨进程：真跑一次假渲染器，字节能按 L2DF 解析', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepfish-fixture-'))
  const out = join(dir, 'frames.bin')
  const run = spawnSync(process.execPath, [
    join(import.meta.dirname, 'fixtures', 'fake-renderer.mjs'),
    '--width', '8', '--height', '6', '--fps', '120', '--frames', '3',
  ], {
    stdio: 'ignore',
    env: { ...process.env, FAKE_RENDERER_OUT: out, FAKE_RENDERER_EXIT: '1' },
  })
  assert.equal(run.error, undefined)
  assert.equal(run.status, 0)
  assert.ok(existsSync(out), '假渲染器应该写出帧文件')
  const parser = new FrameParser()
  const frames = parser.push(readFileSync(out))
  assert.equal(frames.length, 3)
  assert.deepEqual([frames[0].width, frames[0].height], [8, 6])
  assert.equal(frames[0].pixels.length, 8 * 6 * 4)
  // 预乘 Alpha：最外圈是透明（Alpha 0）
  assert.equal(frames[0].pixels[3], 0)
  rmSync(dir, { recursive: true, force: true })
})

test('跨进程：故意失败的渲染器返回非零退出码', () => {
  const run = spawnSync(process.execPath, [
    join(import.meta.dirname, 'fixtures', 'fake-renderer.mjs'),
  ], {
    stdio: 'ignore',
    env: { ...process.env, FAKE_RENDERER_FAIL: '1' },
  })
  assert.equal(run.status, 3)
})
