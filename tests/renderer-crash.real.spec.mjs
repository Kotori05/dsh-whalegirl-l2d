/**
 * 真机崩溃隔离（默认跳过）：强杀渲染器，验证宿主进程不受影响。
 *
 * 运行方式（需要本机有渲染器和模型）：
 *   $env:DEEPFISH_REAL_CRASH = '1'
 *   node --test tests/renderer-crash.real.spec.mjs
 *
 * 为什么默认跳过：这条用例要真的 spawn l2d-render.exe（管道 + 真实模型加载），
 * 在 CI / 沙箱里跑不了，也会拖慢常规测试。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { RendererClient } from '../src/renderer-client.js'
import { locateModel } from '../src/model-library.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const runtimeRoot = existsSync(join(pluginRoot, 'runtime', 'renderer'))
  ? join(pluginRoot, 'runtime')
  : resolve(pluginRoot, '..', 'deepfish-runtime')
const renderer = join(runtimeRoot, 'renderer', 'build', 'Release', 'l2d-render.exe')
const model = locateModel({ root: runtimeRoot, modelPath: process.env.DEEPFISH_MODEL ?? '' })
const enabled = process.env.DEEPFISH_REAL_CRASH === '1'
const skip = !enabled || !existsSync(renderer) || !model
  ? `需要 DEEPFISH_REAL_CRASH=1 且本机有渲染器/模型（renderer=${existsSync(renderer)} model=${!!model}）`
  : false

const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
const waitFor = async (predicate, timeoutMs) => {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return true
    await wait(100)
  }
  return false
}

test('强杀渲染器：客户端收到退出，宿主进程仍活着', { skip, timeout: 180000 }, async () => {
  const cache = mkdtempSync(join(tmpdir(), 'deepfish-crash-cache-'))
  const client = new RendererClient({
    log: { info() {}, warn() {}, error() {}, debug() {} },
    cacheDir: cache,
  })
  try {
    let frames = 0
    let exited = false
    client.on('frame', () => { frames += 1 })
    client.on('exit', () => { exited = true })

    const started = client.start({ exe: renderer, model: model.modelJson, width: 192, height: 256, fps: 30, texScale: 0.25 })
    assert.equal(started.ok, true, started.reason)
    assert.ok(await waitFor(() => frames > 0, 90000), '渲染器应该先出第一帧')

    const pid = client.process?.pid
    assert.ok(pid, '要能拿到渲染器 pid')
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 })
    assert.ok(await waitFor(() => exited, 15000), '客户端应该检测到渲染器退出')

    // 能走到这里 = 渲染器被强杀后，测试进程（模拟宿主）仍然活着
    assert.ok(true)
  } finally {
    try { client.stop('cleanup') } catch { /* ignore */ }
    rmSync(cache, { recursive: true, force: true })
  }
})
