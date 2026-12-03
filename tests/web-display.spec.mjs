import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { test } from 'node:test'
import { apply } from '../index.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(predicate) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(30)
  }
  throw new Error('DeepFish state did not settle')
}

test('DSH presentation uses authenticated same-origin routes and keeps one browser owner', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deepfish-embedded-'))
  let route
  const tools = new Map()
  const web = { register(value) { route = value; return () => { route = null } } }
  const connection = { requestRejection: (req) => req.headers.cookie === 'session=test-session' ? undefined : 401 }
  const ctx = {
    get: (name) => ({ webServer: web, connection })[name],
    on: () => () => {},
    effect: (callback) => callback(),
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
  }
  const http = createServer((req, res) => {
    if (route && (req.url === route.path || req.url.startsWith(route.path + '/'))) void route.handler(req, res)
    else { res.writeHead(404); res.end() }
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const origin = `http://127.0.0.1:${http.address().port}`
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = directory
  let dispose
  try {
    const runtimeDir = join(directory, 'live2d-runtime')
    dispose = apply(ctx, { runtimeDir, autoStart: true, autoMigrate: false, autoInstallElectron: false, displayMode: 'browser', runtimeMode: 'web', startHidden: false })
    const { supervisor, server, frameHub, runtime } = globalThis.__deepfish
    await until(() => supervisor.state.phase === 'running')
    assert.equal(supervisor.state.display, 'browser')
    const request = (path, options = {}) => fetch(`${origin}/deepfish/view/${path}`, { ...options, headers: { cookie: 'session=test-session', ...options.headers } })
    const post = (path, data, headers = {}) => request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data) })
    const tool = tools.get('deepfish_presentation')
    assert.equal((await tool.execute({ mode: 'embedded' })).ok, false)
    assert.equal((await fetch(`${origin}/deepfish/view/state`)).status, 401)
    assert.equal((await post('presentation', { mode: 'embedded' }, { 'sec-fetch-site': 'cross-site' })).status, 403)
    const state = (client, active) => request(`state?client=${client}&active=${active ? 1 : 0}`).then((r) => r.json())
    const a = '0123456789abcdef'
    const b = 'fedcba9876543210'
    const initialState = await state(a, true)
    assert.equal(initialState.owner, true)
    assert.equal(initialState.mode, 'desktop', 'setup guide is available before switching to embedded mode')
    const { renderer, model } = initialState.live2dSetup
    assert.equal(renderer.path, join(runtimeDir, 'renderer', 'build', 'Release'))
    assert.equal(model.path, join(runtimeDir, 'model'))
    assert.match(renderer.source, /^https:\/\/github\.com\//)
    assert.equal(renderer.sdk, 'https://www.live2d.com/sdk/download/native/')
    assert.match(model.source, /^https:\/\/www\.bilibili\.com\//)
    const inactiveTab = await state(b, true)
    assert.equal(inactiveTab.owner, false)
    assert.equal(inactiveTab.live2dSetup, null)
    const enter = await post('presentation', { mode: 'embedded', layer: 'below' })
    assert.equal(enter.status, 200)
    assert.equal(supervisor.state.display, 'embedded')
    assert.equal(supervisor.state.electron.running, false)
    assert.equal((await state(a, true)).layer, 'below')
    assert.equal((await tool.execute({ layer: 'top' })).layer, 'top')
    assert.equal((await state(a, true)).layer, 'top')
    assert.equal((await state(a, false)).owner, false)
    assert.equal((await state(b, true)).owner, true)
    const viewport = { width: 210, height: 300, scaleFactor: 1.75 }
    assert.equal((await post('viewport', { client: a, ...viewport })).status, 409)
    assert.equal((await post('viewport', { client: b, ...viewport, width: 8192 })).status, 409)
    assert.equal((await post('viewport', { client: b, ...viewport })).status, 200)
    assert.deepEqual(supervisor.windowPixels, { width: 368, height: 525 })
    const menu = await request('context-menu.js')
    assert.equal(menu.status, 200)
    assert.match(await menu.text(), /export function createPetMenu/)

    const page = await request('index.html?surface=dsh')
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('content-security-policy'), "frame-ancestors 'self'")
    assert.match(await page.text(), /web-character\.js/)
    assert.equal((await request('pet/urls')).status, 404)
    assert.equal((await fetch(`${server.baseUrl}/pet/presentation?ticket=${server.browserTicket}`)).status, 401)
    assert.equal((await post('settings', { shape: 'chibi' })).status, 200)
    assert.equal((await state(b, true)).config.shape, 'chibi')
    await runtime.call('hide', {})
    assert.equal((await state(b, true)).visible, false)
    await runtime.call('show', {})
    assert.equal((await state(b, true)).visible, true)
    server.pushUiEvent({ type: 'bubble', text: '网页内嵌测试' })
    const events = await request('pet/ui-events?since=0').then((r) => r.json())
    assert.ok(events.events.some((event) => event.type === 'bubble' && event.text === '网页内嵌测试'))

    frameHub.publish({ width: 2, height: 2, pixels: Buffer.alloc(16, 32) })
    const reader = (await request('frames')).body.getReader()
    const { value } = await reader.read()
    assert.equal(Buffer.from(value).subarray(0, 4).toString(), 'L2DF')
    await reader.cancel()
    await until(() => frameHub.stats().subscribers === 0)

    assert.equal((await fetch(`${origin}/deepfish/view/quit`, { method: 'POST' })).status, 401)
    assert.equal((await post('quit', { client: b }, { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await post('quit', { client: a })).status, 409)
    for (const layer of ['top', 'below']) {
      assert.equal((await tool.execute({ layer })).layer, layer)
      assert.equal((await state(b, true)).running, true)
      assert.equal((await post('quit', { client: b })).status, 200)
      assert.equal(supervisor.state.paused, true)
      assert.equal((await state(b, true)).running, false)
      await tools.get('show').execute({})
      const resumed = await state(b, true)
      assert.equal(resumed.running, true)
      assert.equal(resumed.visible, true)
      assert.equal(resumed.layer, layer)
    }

    // The guide updates from disk without restarting the running fallback character.
    mkdirSync(renderer.path, { recursive: true })
    writeFileSync(join(renderer.path, 'l2d-render.exe'), 'test fixture')
    await until(async () => (await state(b, true)).live2dSetup?.renderer === null)
    assert.deepEqual((await state(b, true)).live2dSetup, { renderer: null, model })
    mkdirSync(model.path, { recursive: true })
    writeFileSync(join(model.path, '大肥鱼.model3.json'), '{}')
    await until(async () => (await state(b, true)).live2dSetup === null)
    assert.equal((await state(b, true)).frames, false)
  } finally {
    dispose?.()
    http.closeAllConnections()
    await new Promise((resolve) => http.close(resolve))
    if (dispose) await until(() => !globalThis.__deepfish?.server.server)
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
    rmSync(directory, { recursive: true, force: true })
  }
})
