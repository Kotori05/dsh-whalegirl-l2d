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
    const extra = join(runtimeDir, 'model', 'other')
    mkdirSync(extra, { recursive: true })
    const fixture = JSON.stringify({ Version: 3, FileReferences: { Moc: 'model.moc3', Textures: ['texture.png'] } })
    writeFileSync(join(extra, 'broken.model3.json'), 'null')
    writeFileSync(join(extra, 'other.model3.json'), fixture)
    writeFileSync(join(extra, 'model.moc3'), 'test fixture')
    writeFileSync(join(extra, 'texture.png'), 'test fixture')
    const config = { runtimeDir, autoStart: true, autoMigrate: false, autoInstallElectron: false, displayMode: 'browser', startHidden: false }
    dispose = apply(ctx, config)
    const { supervisor, server, runtime } = globalThis.__deepfish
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
    assert.equal(initialState.visible, true, 'a fresh profile honors startHidden=false')
    assert.equal(initialState.mode, 'desktop', 'setup guide is available before switching to embedded mode')
    const setup = initialState.live2dSetup
    assert.deepEqual(Object.keys(setup).sort(), ['importEnabled', 'model', 'modelDir', 'modelSource', 'runtimeAvailable'])
    assert.equal(setup.model, 'other')
    assert.equal(setup.importEnabled, true)
    assert.equal(typeof setup.runtimeAvailable, 'boolean')
    assert.equal(setup.modelDir, join(runtimeDir, 'model'))
    assert.match(setup.modelSource, /^https:\/\/www\.bilibili\.com\//)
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

    const autodiscovered = await request('pet/model/info').then((r) => r.json())
    assert.equal(autodiscovered.available, true)
    assert.equal(autodiscovered.name, 'other')
    assert.equal(autodiscovered.runtimeAvailable, setup.runtimeAvailable)
    assert.equal(Object.hasOwn(autodiscovered, 'coreAvailable'), false)
    assert.equal(Object.hasOwn(autodiscovered, 'frameworkAvailable'), false)
    assert.equal((await fetch(`${origin}/deepfish/view/pet/model/info`)).status, 401)
    assert.equal((await fetch(`${origin}/deepfish/view/pet/model/texture.png`)).status, 401)
    assert.equal((await fetch(`${server.baseUrl}/pet/model/texture.png?revision=${autodiscovered.revision}`)).status, 401)
    assert.equal((await request('pet/model/unsafe.js')).status, 404)
    const uploadHeaders = { 'content-type': 'application/x-deepfish-model-folder' }
    const upload = (headers, body) => request('model/import', { method: 'POST', headers, body })
    const folder = (entries) => {
      const manifest = Buffer.from(JSON.stringify(entries.map(([path, value]) => ({ path, size: Buffer.byteLength(value) }))))
      const size = Buffer.alloc(4)
      size.writeUInt32BE(manifest.length)
      return Buffer.concat([size, manifest, ...entries.map(([, value]) => Buffer.from(value))])
    }
    const model = folder([
      ['测试/可用.model3.json', JSON.stringify({ Version: 3, FileReferences: { Moc: '可用.moc3', Textures: ['texture.png'] } })],
      ['测试/可用.moc3', 'test fixture'], ['测试/texture.png', 'test fixture'],
    ])
    assert.equal((await upload({ ...uploadHeaders, 'sec-fetch-site': 'cross-site' }, model)).status, 403)
    assert.equal((await fetch(`${origin}/deepfish/view/model/import`, { method: 'POST', headers: uploadHeaders, body: model })).status, 401)
    assert.equal((await upload({ 'content-type': 'application/zip' }, Buffer.alloc(4))).status, 400)
    assert.equal((await upload(uploadHeaders, Buffer.alloc(4))).status, 400)
    const imported = await upload(uploadHeaders, model)
    assert.equal(imported.status, 200, await imported.clone().text())
    assert.deepEqual(await imported.json(), { ok: true, name: '可用' })
    const info = await request('pet/model/info').then((r) => r.json())
    assert.equal(info.manifest, '可用.model3.json')
    assert.ok(info.revision > 1)
    const manifestResponse = await request(`pet/model/${encodeURIComponent(info.manifest)}?revision=${info.revision}`)
    assert.equal(manifestResponse.status, 200)
    assert.equal((await manifestResponse.json()).FileReferences.Moc, '可用.moc3')
    assert.equal((await request(`pet/model/texture.png?revision=${info.revision}`)).headers.get('content-type'), 'image/png')
    assert.equal((await request('pet/model/texture.png?revision=invalid')).status, 404)
    assert.equal((await state(b, true)).live2dSetup.model, '可用')
    const changedEvents = await request('pet/ui-events?since=0').then((r) => r.json())
    assert.ok(changedEvents.events.some((event) => event.type === 'live2d-model-changed'))

    config.allowCustomModels = false
    config.modelPath = join(extra, 'other.model3.json')
    assert.equal((await state(b, true)).live2dSetup.importEnabled, false)
    assert.equal((await request('pet/model/info').then((r) => r.json())).available, false)
    assert.equal((await upload(uploadHeaders, model)).status, 403)
    assert.equal((await upload({ 'content-type': 'application/zip' }, Buffer.alloc(4))).status, 403)

    const standard = join(setup.modelDir, 'DeepSeek')
    mkdirSync(standard, { recursive: true })
    writeFileSync(join(standard, '大肥鱼.model3.json'), fixture)
    writeFileSync(join(standard, 'model.moc3'), 'test fixture')
    writeFileSync(join(standard, 'texture.png'), 'test fixture')
    config.modelPath = ''
    const backToDefault = await request('pet/model/info').then((r) => r.json())
    assert.equal(backToDefault.name, '大肥鱼')
    assert.ok(backToDefault.revision > info.revision)
    assert.equal((await request(`pet/model/texture.png?revision=${info.revision}`)).status, 404)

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

    const legacySdk = join(directory, 'deepfish', 'data', 'web-sdk')
    mkdirSync(legacySdk, { recursive: true })
    writeFileSync(join(legacySdk, 'live2dcubismcore.min.js'), '/* test fixture */')
    assert.equal((await state(b, true)).live2dSetup.runtimeAvailable, setup.runtimeAvailable)
    assert.equal((await request('pet/vendor/live2dcubismcore.min.js')).status, 404)
    assert.equal((await fetch(`${server.baseUrl}/pet/vendor/live2dcubismcore.min.js`, {
      headers: { authorization: `Bearer ${server.token}` },
    })).status, 404)
    assert.equal((await request('cubism-framework.js')).status, 404)
    assert.equal(setup.runtimeAvailable, true)
    assert.equal((await fetch(`${origin}/deepfish/view/mochi-runtime.js`)).status, 401)
    for (const moduleName of ['mochi-runtime.js', 'mochi-character.js']) {
      const bundle = await request(moduleName)
      assert.equal(bundle.status, 200)
      assert.match(bundle.headers.get('content-type'), /text\/javascript/)
      await bundle.arrayBuffer()
    }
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
