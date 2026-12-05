/**
 * 浏览器显示模式测试：**连 Electron 都不需要**。
 *
 * 这条路径是给「Electron 起不来的机器」兜底的（低完整性令牌、企业策略、
 * 没网下载）：插件把角色页面挂在本机 HTTP 上，用户用任何浏览器打开就能看见。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ControlServer } from '../src/control-server.js'
import { FrameHub } from '../src/frame-hub.js'
import { RuntimeSupervisor } from '../src/runtime-supervisor.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 造一套临时目录。 */
function tempDirs() {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-browser-'))
  const dirs = {
    dshHome: base,
    data: join(base, 'data'),
    root: join(base, 'deepfish'),
    runtime: join(base, 'runtime'),
    logs: join(base, 'logs'),
    electron: join(base, 'electron'),
    deepfish: join(base, 'deepfish-root'),
    control: join(base, 'control.json'),
    lease: join(base, 'lease.json'),
  }
  mkdirSync(dirs.data, { recursive: true })
  mkdirSync(dirs.deepfish, { recursive: true })
  return { base, dirs }
}

/** 建一个控制通道。 */
async function makeServer(dirs, getMode = () => 'web') {
  const hub = new FrameHub()
  const server = new ControlServer({
    log: silentLog,
    frameHub: hub,
    uiDir: join(import.meta.dirname, '..', 'ui'),
    controlFile: dirs.control,
    getConfig: () => ({ hostLeaseTimeoutMs: 60000 }),
    nonce: 'browser-nonce',
    getMode,
  })
  await server.listen()
  return { server, hub }
}

test('浏览器地址带长期票据与运行时模式', async () => {
  const { base, dirs } = tempDirs()
  const { server } = await makeServer(dirs, () => 'web')
  try {
    const url = server.browserUrl
    assert.match(url, /browser=1/)
    assert.match(url, /mode=web/)
    assert.match(url, /ticket=[0-9a-f]{48}/)
    assert.equal(url, server.browserUrl, '地址要稳定（不要把票据做成一次性）')
  } finally {
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('/pet/urls 需要认证，返回页面/帧/事件三个地址', async () => {
  const { base, dirs } = tempDirs()
  const { server } = await makeServer(dirs)
  try {
    const unauthorized = await fetch(`${server.baseUrl}/pet/urls`)
    assert.equal(unauthorized.status, 401)
    const response = await fetch(`${server.baseUrl}/pet/urls`, {
      headers: { authorization: `Bearer ${server.token}` },
    })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.match(payload.browser, /index\.html/)
    assert.match(payload.frames, /\/frames\?ticket=/)
    assert.match(payload.events, /\/pet\/ui-events\?ticket=/)
  } finally {
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('浏览器票据能拉帧、拉 UI 事件、上报交互', async () => {
  const { base, dirs } = tempDirs()
  const inputs = []
  const hub = new FrameHub()
  const server = new ControlServer({
    log: silentLog,
    frameHub: hub,
    uiDir: join(import.meta.dirname, '..', 'ui'),
    controlFile: dirs.control,
    getConfig: () => ({}),
    nonce: 'n',
    onInput: (input) => inputs.push(input),
  })
  await server.listen()
  try {
    const ticket = server.browserTicket
    // 帧流
    const controller = new AbortController()
    const frames = await fetch(`${server.baseUrl}/frames?ticket=${ticket}`, { signal: controller.signal })
    assert.equal(frames.status, 200)
    const reader = frames.body.getReader()
    hub.publish({ width: 2, height: 2, pixels: Buffer.alloc(16, 1) })
    const { value } = await reader.read()
    assert.equal(Buffer.from(value).length, 32)
    controller.abort()
    await reader.cancel().catch(() => {})

    // UI 事件
    server.pushUiEvent({ type: 'bubble', text: '你好' })
    const events = await (await fetch(`${server.baseUrl}/pet/ui-events?since=0&ticket=${ticket}`)).json()
    assert.equal(events.events.length, 1)

    // 交互上报（浏览器没有控制 token，靠票据）
    const posted = await fetch(`${server.baseUrl}/pet/input?ticket=${ticket}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'tap', zone: 'head' }),
    })
    assert.equal(posted.status, 200)
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].action, 'tap')

    // 错误的票据要被拒
    const bad = await fetch(`${server.baseUrl}/pet/input?ticket=deadbeef`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(bad.status, 401)
  } finally {
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('displayMode=browser：完全不碰 Electron 也能起来', async () => {
  const { base, dirs } = tempDirs()
  const { server } = await makeServer(dirs)
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({ displayMode: 'browser', hostLeaseTimeoutMs: 60000, fps: 60, scale: 1, shape: 'small' }),
    dirs,
    pluginRoot: join(base, 'plugin'),
    pluginDesktopDir: join(base, 'desktop'),
    log: silentLog,
    server,
  })
  try {
    const result = await supervisor.start()
    assert.equal(result.ok, true)
    assert.equal(supervisor.state.display, 'browser')
    assert.equal(supervisor.state.mode, 'web')
    assert.match(supervisor.state.browserUrl, /browser=1/)
    assert.equal(supervisor.state.phase, 'running')
  } finally {
    await supervisor.dispose()
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('旧配置和原生可执行文件不会改变浏览器或网页内嵌的运行时', async (t) => {
  for (const [runtimeMode, surface, exePath] of [
    ['native', 'browser', ['bin', 'DeepFish.Runtime.exe']],
    ['renderer', 'embedded', ['renderer', 'build', 'Release', 'l2d-render.exe']],
  ]) {
    await t.test(surface, async (subtest) => {
      const { base, dirs } = tempDirs()
      subtest.after(() => rmSync(base, { recursive: true, force: true }))
      const legacyExe = join(dirs.deepfish, ...exePath)
      mkdirSync(join(dirs.deepfish, ...exePath.slice(0, -1)), { recursive: true })
      writeFileSync(legacyExe, 'legacy executable')
      mkdirSync(join(dirs.deepfish, 'model'), { recursive: true })
      const model = join(dirs.deepfish, 'model', '大肥鱼.model3.json')
      writeFileSync(model, '{}')
      const supervisor = new RuntimeSupervisor({
        getConfig: () => ({ displayMode: 'browser', runtimeMode, preferLive2D: true }),
        getPresentation: () => surface === 'embedded' ? 'embedded' : 'desktop',
        dirs,
        pluginRoot: join(base, 'plugin'),
        pluginDesktopDir: join(base, 'desktop'),
        log: silentLog,
        server: { baseUrl: 'http://127.0.0.1' },
      })
      try {
        assert.equal((await supervisor.start()).display, surface)
        assert.equal(supervisor.state.mode, 'web')
        assert.equal(supervisor.state.hasFrames, false)
        assert.equal(supervisor.state.electron.running, false)
        assert.equal((await supervisor.pause()).paused, true)
        assert.equal(supervisor.state.phase, 'stopped')
        assert.equal((await supervisor.resume()).display, surface)
        assert.equal(supervisor.state.paused, false)
        assert.equal(existsSync(legacyExe), true)
        assert.equal(existsSync(model), true)
      } finally {
        await supervisor.dispose()
      }
    })
  }
})

test('displayMode=auto：Electron 装不上时自动退回浏览器显示', async () => {
  const { base, dirs } = tempDirs()
  const { server } = await makeServer(dirs)
  // 没有任何 Electron、也不许下载 → 应该走浏览器兜底，而不是报失败
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({
      displayMode: 'auto',
      autoInstallElectron: false,
      electronVersion: '39.8.10',
      hostLeaseTimeoutMs: 60000,
      fps: 60,
      scale: 1,
      shape: 'small',
    }),
    dirs,
    pluginRoot: join(base, 'plugin'),
    pluginDesktopDir: join(base, 'desktop'),
    log: silentLog,
    server,
  })
  try {
    const result = await supervisor.start()
    assert.equal(result.ok, true, '应该落到浏览器显示，而不是失败')
    assert.equal(supervisor.state.display, 'browser')
    assert.ok(supervisor.state.lastError, '要把「为什么没用 Electron」记下来')
  } finally {
    await supervisor.dispose()
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('低完整性：直接走浏览器，不去下载 Electron', async () => {
  const { base, dirs } = tempDirs()
  const { server } = await makeServer(dirs)
  // 注意：autoInstallElectron 是 true，但完整性为 low → 应该跳过整个下载流程
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({
      displayMode: 'auto',
      autoInstallElectron: true,
      electronVersion: '39.8.10',
      hostLeaseTimeoutMs: 60000,
    }),
    dirs,
    pluginRoot: join(base, 'plugin'),
    pluginDesktopDir: join(base, 'desktop'),
    log: silentLog,
    server,
    integrity: { level: 'low', low: true, sid: 'S-1-16-4096' },
  })
  try {
    const started = Date.now()
    const result = await supervisor.start()
    assert.equal(result.ok, true)
    assert.equal(supervisor.state.display, 'browser')
    assert.match(supervisor.state.lastError, /低完整性/)
    // 没有下载目录，说明确实跳过了供给
    assert.equal(existsSync(join(dirs.electron, '39.8.10')), false, '不该去装 Electron')
    assert.ok(Date.now() - started < 5000, '应该立刻起，不等下载')
  } finally {
    await supervisor.dispose()
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('displayMode=electron：没有 Electron 就明确失败（不偷偷降级）', async () => {
  const { base, dirs } = tempDirs()
  const { server } = await makeServer(dirs)
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({
      displayMode: 'electron',
      autoInstallElectron: false,
      electronVersion: '39.8.10',
      hostLeaseTimeoutMs: 60000,
    }),
    dirs,
    pluginRoot: join(base, 'plugin'),
    pluginDesktopDir: join(base, 'desktop'),
    log: silentLog,
    server,
  })
  try {
    const result = await supervisor.start()
    assert.equal(result.ok, false)
    assert.equal(supervisor.state.phase, 'runtime-unavailable')
    assert.equal(supervisor.state.display, null)
  } finally {
    await supervisor.dispose()
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }
})
