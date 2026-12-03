/** 崩溃隔离：渲染器异常退出不应该把 Host 拖垮。 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RuntimeSupervisor } from '../src/runtime-supervisor.js'

/** 造一个会发事件的假渲染器，并启动 supervisor（浏览器显示，不碰 Electron）。 */
async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'deepfish-crash-isolation-'))
  const deepfish = join(root, 'deepfish')
  const rendererExe = join(deepfish, 'renderer', 'build', 'Release', 'l2d-render.exe')
  const model = join(deepfish, 'model', '大肥鱼.model3.json')
  mkdirSync(join(deepfish, 'renderer', 'build', 'Release'), { recursive: true })
  mkdirSync(join(deepfish, 'model'), { recursive: true })
  writeFileSync(rendererExe, 'test renderer placeholder')
  writeFileSync(model, '{}')

  const renderer = new EventEmitter()
  renderer.start = () => ({ ok: true })
  renderer.stop = () => {}
  renderer.send = () => true
  renderer.sendAll = () => 0
  renderer.resize = () => {}
  renderer.stats = () => ({ running: true })

  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({ fps: 30, scale: 1, shape: 'small', runtimeMode: 'renderer', displayMode: 'browser', restartOnCrash: true }),
    dirs: {
      data: root,
      deepfish,
      lease: join(root, 'deepfish-test-lease.json'),
    },
    pluginRoot: process.cwd(),
    pluginDesktopDir: process.cwd(),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    frameHub: { stats: () => ({}), publish() {}, subscribe: () => ({ unsubscribe() {} }) },
    server: null,
    backend: {},
    createRenderer: () => renderer,
  })
  await supervisor.start()
  return { supervisor, renderer, root }
}

test('渲染器退出：只记日志，不抛异常、不把状态打成 failed', async () => {
  const { supervisor, renderer, root } = await boot()
  try {
    assert.doesNotThrow(() => renderer.emit('exit', { code: 1, stopping: false }))
    assert.notEqual(supervisor.state.phase, 'failed', '渲染器崩了不代表整个运行时失败')
  } finally {
    await supervisor.dispose().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test('渲染器故障事件：同样不向上冒泡', async () => {
  const { supervisor, renderer, root } = await boot()
  try {
    assert.doesNotThrow(() => renderer.emit('fault', '协议错帧'))
    assert.equal(supervisor.state.lastError, '协议错帧', '错误要记在状态里，便于诊断')
  } finally {
    await supervisor.dispose().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})
