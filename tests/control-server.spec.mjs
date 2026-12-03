/**
 * 控制通道测试：认证、Origin 防护、握手、帧流、UI 事件、路径穿越。
 *
 * 这些是任务书 §7 里明确要求的安全行为，必须有自动化回归。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { ControlServer } from '../src/control-server.js'
import { FrameHub } from '../src/frame-hub.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
let dir
let hub
let server
let config = { hostLeaseTimeoutMs: 90000, fps: 60 }
const helloCalls = []
const controlCalls = []

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deepfish-control-'))
  mkdirSync(join(dir, 'ui'), { recursive: true })
  writeFileSync(join(dir, 'ui', 'index.html'), '<!doctype html><title>x</title>')
  hub = new FrameHub()
  server = new ControlServer({
    log: silentLog,
    frameHub: hub,
    uiDir: join(dir, 'ui'),
    controlFile: join(dir, 'control.json'),
    getConfig: () => config,
    getUiConfig: () => ({ shape: 'chibi', scale: 1.2, outfit: ['长裙'] }),
    onControl: (payload) => { controlCalls.push(payload); return true },
    nonce: 'test-nonce',
    onHello: (payload) => {
      helloCalls.push(payload)
    },
  })
  await server.listen()
})

after(async () => {
  await server.close()
  rmSync(dir, { recursive: true, force: true })
})

/** 带认证的请求。 */
function auth(path, options = {}) {
  return fetch(server.baseUrl + path, {
    ...options,
    headers: { authorization: `Bearer ${server.token}`, ...(options.headers ?? {}) },
  })
}

test('/health 不需要认证，回 nonce', async () => {
  const response = await fetch(`${server.baseUrl}/health`)
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.nonce, 'test-nonce')
})

test('没有 token 的业务接口一律 401', async () => {
  const response = await fetch(`${server.baseUrl}/pet/config`)
  assert.equal(response.status, 401)
})

test('带 Origin 的网页请求一律 403', async () => {
  const response = await fetch(`${server.baseUrl}/pet/config`, {
    headers: { authorization: `Bearer ${server.token}`, origin: 'https://evil.example' },
  })
  assert.equal(response.status, 403)
})

test('自己页面的 Origin 放行', async () => {
  const response = await auth('/pet/config', { headers: { origin: server.baseUrl } })
  assert.equal(response.status, 200)
})

test('握手：nonce 不对 → 409，对了 → 拿到帧地址和页面地址', async () => {
  const wrong = await auth('/pet/hello', { method: 'POST', body: JSON.stringify({ nonce: 'bad' }) })
  assert.equal(wrong.status, 409)
  const ok = await auth('/pet/hello', { method: 'POST', body: JSON.stringify({ nonce: 'test-nonce', pid: 1 }) })
  assert.equal(ok.status, 200)
  const payload = await ok.json()
  assert.match(payload.framesUrl, /\/frames\?ticket=/)
  assert.match(payload.uiUrl, /\/[0-9a-f]{16}\/index\.html\?ticket=/)
  assert.equal(payload.config.fps, 60)
  assert.equal(payload.config.shape, 'chibi')
  assert.equal(payload.config.outfit[0], '长裙')
  assert.equal(helloCalls.length >= 1, true, '握手要通知监督者（spawn 成功≠窗口就绪）')
  assert.equal(helloCalls[0].pid, 1)
})

test('帧流：票据对才给，连上就能收到 L2DF 帧', async () => {
  const hello = await auth('/pet/hello', { method: 'POST', body: JSON.stringify({ nonce: 'test-nonce' }) })
  const { framesUrl } = await hello.json()
  const controller = new AbortController()
  const response = await fetch(framesUrl, { signal: controller.signal })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/octet-stream')
  const reader = response.body.getReader()
  // 推一帧进去
  hub.publish({ width: 2, height: 2, pixels: Buffer.alloc(16, 7) })
  const { value } = await reader.read()
  const frame = Buffer.from(value)
  assert.equal(frame.length, 16 + 16)
  assert.equal(frame.readInt32LE(0), 0x4644324c)
  assert.equal(frame.readInt32LE(4), 2)
  controller.abort()
  await reader.cancel().catch(() => {})
})

test('帧流：票据不对 401', async () => {
  const response = await fetch(`${server.baseUrl}/frames?ticket=deadbeef`)
  assert.equal(response.status, 401)
})

test('UI 事件：按 since 增量返回，票据授权', async () => {
  const hello = await auth('/pet/hello', { method: 'POST', body: JSON.stringify({ nonce: 'test-nonce' }) })
  const payload = await hello.json()
  const ticket = new URL(payload.uiUrl).searchParams.get('ticket')
  server.pushUiEvent({ type: 'bubble', text: '你好' })
  const first = await (await fetch(`${server.baseUrl}/pet/ui-events?since=0&ticket=${ticket}`)).json()
  assert.equal(first.events.length, 1)
  assert.equal(first.events[0].text, '你好')
  const id = first.events[0].id
  server.pushUiEvent({ type: 'visible', value: false })
  const second = await (await fetch(`${server.baseUrl}/pet/ui-events?since=${id}&ticket=${ticket}`)).json()
  assert.equal(second.events.length, 1)
  assert.equal(second.events[0].type, 'visible')
  const none = await (await fetch(`${server.baseUrl}/pet/ui-events?since=${second.events[0].id}&ticket=${ticket}`)).json()
  assert.equal(none.events.length, 0)
})

test('UI 事件：没有票据 401', async () => {
  const response = await fetch(`${server.baseUrl}/pet/ui-events?since=0`)
  assert.equal(response.status, 401)
})

test('Electron 握手票据可长期控制面板，并读取 UI 配置', async () => {
  const hello = await auth('/pet/hello', { method: 'POST', body: JSON.stringify({ nonce: 'test-nonce' }) })
  const payload = await hello.json()
  const ticket = new URL(payload.uiUrl).searchParams.get('ticket')

  const configResponse = await fetch(`${server.baseUrl}/pet/config?ticket=${ticket}`)
  assert.equal(configResponse.status, 200)
  const configPayload = await configResponse.json()
  assert.equal(configPayload.config.shape, 'chibi')
  assert.deepEqual(configPayload.config.outfit, ['长裙'])
  assert.equal(configPayload.config.fps, undefined, '页面票据只读取 UI 状态，不泄露完整 Host 配置')

  const controlResponse = await fetch(`${server.baseUrl}/pet/control?ticket=${ticket}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ wearing: ['长裙'] }),
  })
  assert.equal(controlResponse.status, 200)
  assert.equal((await controlResponse.json()).ok, true)
  assert.deepEqual(controlCalls.at(-1), { wearing: ['长裙'] })
})

test('新 Electron 握手会轮换旧 UI 会话票据', async () => {
  const first = await auth('/pet/hello', { method: 'POST', body: JSON.stringify({ nonce: 'test-nonce' }) })
  const firstTicket = new URL((await first.json()).uiUrl).searchParams.get('ticket')
  const second = await auth('/pet/hello', { method: 'POST', body: JSON.stringify({ nonce: 'test-nonce' }) })
  const secondTicket = new URL((await second.json()).uiUrl).searchParams.get('ticket')
  assert.notEqual(firstTicket, secondTicket)

  const stale = await fetch(`${server.baseUrl}/pet/control?ticket=${firstTicket}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ shape: 'chibi' }),
  })
  assert.equal(stale.status, 401)
})

test('静态页面：正常取到，路径穿越被拒', async () => {
  const hello = await auth('/pet/hello', { method: 'POST', body: JSON.stringify({ nonce: 'test-nonce' }) })
  const payload = await hello.json()
  const prefix = new URL(payload.uiUrl).pathname.replace(/\/index\.html$/, '')
  const page = await fetch(`${server.baseUrl}${prefix}/index.html`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type'), /text\/html/)
  const traversal = await fetch(`${server.baseUrl}${prefix}/../../control.json`)
  assert.ok([400, 401, 403, 404].includes(traversal.status), `路径穿越必须被拒，实际 ${traversal.status}`)
  const body = await traversal.text()
  assert.ok(!body.includes('nonce'), '不能把 control.json 的内容漏出去')
})

test('上报交互计数', async () => {
  const before = server.diagnostics().inputs
  await auth('/pet/input', { method: 'POST', body: JSON.stringify({ action: 'tap', zone: 'head' }) })
  assert.equal(server.diagnostics().inputs, before + 1)
})

test('control.json 写着状态和地址（不含日志泄露）', () => {
  const content = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8'))
  assert.equal(content.state, 'running')
  assert.equal(content.url, server.baseUrl)
  assert.equal(content.nonce, 'test-nonce')
  assert.equal(typeof content.token, 'string')
  assert.ok(content.token.length >= 32)
})

test('配置变化会推一条 config 事件并升级版本号', async () => {
  const before = server.configVersion
  server.broadcastConfig({ fps: 30 })
  assert.equal(server.configVersion, before + 1)
  assert.ok(server.uiEvents.some((event) => event.type === 'config' && event.config.fps === 30))
})

test('请求体过大被拒', async () => {
  const big = 'x'.repeat(2 * 1024 * 1024)
  const response = await auth('/pet/state', { method: 'POST', body: big }).catch((error) => error)
  // 服务端会先断连（413 可能来不及写完），两种都算通过
  assert.ok(response instanceof Error || response.status === 413)
})

test('resetUiEvents 清空队列并从 1 重新计数', () => {
  server.pushUiEvent({ type: 'quit' })
  server.pushUiEvent({ type: 'bubble', text: 'old' })
  server.resetUiEvents()
  server.pushUiEvent({ type: 'bubble', text: 'new' })
  assert.equal(server.uiEvents.length, 1, '旧事件要被清掉')
  assert.equal(server.uiEvents[0].type, 'bubble')
  assert.equal(server.uiEvents[0].text, 'new')
  assert.equal(server.uiEventSeq, 1, '序号要从 1 重新开始')
})

test('URL 列表同时提供普通浏览器与未来 DSH 页面内嵌地址', async () => {
  const response = await auth('/pet/urls')
  assert.equal(response.status, 200)
  const urls = await response.json()
  assert.match(urls.browser, /surface=browser/)
  assert.match(urls.dshPage, /surface=dsh/)
  assert.match(urls.dshPage, /ticket=/)
})
