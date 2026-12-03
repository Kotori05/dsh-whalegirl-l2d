/** 窗口尺寸 → 渲染器尺寸同步（DIP × 显示器缩放 = 物理像素）。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RuntimeSupervisor } from '../src/runtime-supervisor.js'

/** 造一个只关心 resize 的 supervisor。 */
function makeSupervisor() {
  const calls = []
  const renderer = {
    on() {},
    sendAll: () => 0,
    send: () => true,
    stop() {},
    resize: (width, height) => { calls.push({ width, height }) },
    stats: () => ({ running: true }),
  }
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({ fps: 30, scale: 1, shape: 'small' }),
    dirs: { data: process.cwd(), lease: `${process.cwd()}/deepfish-test-lease.json` },
    pluginRoot: process.cwd(),
    pluginDesktopDir: process.cwd(),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    frameHub: { stats: () => ({}), publish() {}, subscribe: () => ({ unsubscribe() {} }) },
    server: null,
    backend: {},
    createRenderer: () => renderer,
  })
  supervisor.renderer = renderer
  return { supervisor, calls }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('窗口变大后按 DIP × 缩放 给渲染器发 resize', async () => {
  const { supervisor, calls } = makeSupervisor()
  assert.equal(supervisor.setWindowSize({ bounds: { width: 400, height: 600 }, scaleFactor: 1.5 }), true)
  await wait(300)
  assert.deepEqual(calls, [{ width: 600, height: 900 }], '普通 150% DPI 窗口应保持物理像素分辨率，不再被 720p 过早压缩')
})

test('只用角色视口渲染，气泡透明区扩张不触发重采样', async () => {
  const { supervisor, calls } = makeSupervisor()
  const contentSize = { width: 160, height: 200 }
  assert.equal(supervisor.setWindowSize({ bounds: { width: 204, height: 296 }, contentSize, scaleFactor: 1.5 }), true)
  assert.equal(supervisor.setWindowSize({ bounds: { width: 204, height: 424 }, contentSize, scaleFactor: 1.5 }), false)
  await wait(300)
  assert.deepEqual(calls, [{ width: 240, height: 300 }])
})

test('网页视口按浏览器 DPR 出帧，体型和旧的比例设置不覆盖已测量尺寸', async () => {
  const { supervisor, calls } = makeSupervisor()
  assert.equal(supervisor.setWindowSize({ contentSize: { width: 210, height: 300 }, scaleFactor: 1.75, surface: 'embedded' }), true)
  await wait(300)
  await supervisor.applyConfig({ fps: 30, scale: 1.7, shape: 'full' }, { fps: 30, scale: 1, shape: 'small' })
  assert.deepEqual(calls, [{ width: 368, height: 525 }])
})

test('尺寸没变就不重复下发', async () => {
  const { supervisor, calls } = makeSupervisor()
  supervisor.setWindowSize({ bounds: { width: 400, height: 600 }, scaleFactor: 1 })
  await wait(250)
  assert.equal(supervisor.setWindowSize({ bounds: { width: 400, height: 600 }, scaleFactor: 1 }), false)
  await wait(250)
  assert.equal(calls.length, 1)
})

test('桌面 10% 滑条允许低于 80 DIP 的有效角色画区', async () => {
  const { supervisor, calls } = makeSupervisor()
  assert.equal(supervisor.setWindowSize({ contentSize: { width: 73, height: 104 }, scaleFactor: 1, surface: 'desktop' }), true)
  await wait(300)
  assert.deepEqual(calls, [{ width: 73, height: 104 }])
})

test('尺寸太小（收起/异常值）时忽略', () => {
  const { supervisor } = makeSupervisor()
  assert.equal(supervisor.setWindowSize({ bounds: { width: 0, height: 0 } }), false)
  assert.equal(supervisor.setWindowSize({}), false)
})

test('缩放系数被夹在 1~3 之间', async () => {
  const { supervisor, calls } = makeSupervisor()
  supervisor.setWindowSize({ bounds: { width: 100, height: 100 }, scaleFactor: 9 })
  await wait(250)
  assert.deepEqual(calls, [{ width: 300, height: 300 }])
})

test('超大窗口按 1600 高封顶（保持宽高比）', async () => {
  const { supervisor, calls } = makeSupervisor()
  supervisor.setWindowSize({ bounds: { width: 400, height: 600 }, scaleFactor: 3 })
  await wait(300)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].height, 1600, '高度封顶到 1600')
  assert.ok(calls[0].width < 1200, '宽度按比例缩小')
})
