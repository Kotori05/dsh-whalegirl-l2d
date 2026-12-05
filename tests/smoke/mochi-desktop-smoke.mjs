#!/usr/bin/env node
// node tests/smoke/mochi-desktop-smoke.mjs <staged-plugin> <model-json> <electron-exe> <output-dir>
// Optional local diagnostics: --software-webgl --no-gpu-sandbox --no-chromium-sandbox
// The staged plugin must contain its bundled ui/mochi-runtime.js.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const options = new Set(args.slice(4))
const softwareWebgl = options.delete('--software-webgl')
const gpuSandbox = !options.delete('--no-gpu-sandbox')
const chromiumSandbox = !options.delete('--no-chromium-sandbox')
assert.ok(args.length >= 4 && !options.size, 'Supply the staged plugin, model JSON, Electron executable, and output directory')
const [plugin, model, electron] = args.slice(0, 3).map(path => realpathSync(path))
assert.ok(existsSync(join(plugin, 'ui', 'mochi-runtime.js')), 'Mochi2D runtime bundle is missing')
const out = resolve(args[3])
mkdirSync(out, { recursive: true })
const home = mkdtempSync(join(out, 'run-'))
const electronHome = join(home, 'electron-user-data')
mkdirSync(electronHome, { recursive: true })
process.env.DSH_HOME = home
delete process.env.DSH_PROFILE
delete process.env.DSH_PROFILE_DIR

const report = { ok: false, home, expectedModel: basename(model), softwareWebgl, gpuSandbox, chromiumSandbox, checks: {}, uiLogs: [] }
const redact = text => text.replace(/([?&]ticket=)[^&\s]+/g, '$1[redacted]')
let dispose
let child
let exit
const sockets = []

async function until(label, inspect, timeout = 13000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (exit) throw new Error(`Electron exited before ${label}: ${JSON.stringify(exit)}`)
    const value = await inspect()
    if (value) return value
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  sockets.push(socket)
  await new Promise((ready, fail) => {
    socket.addEventListener('open', ready, { once: true })
    socket.addEventListener('error', fail, { once: true })
  })
  let sequence = 0
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    const finish = pending.get(message.id)
    if (finish) finish(message)
  })
  function send(method, params = {}) {
    const id = ++sequence
    return new Promise((resolveReply, rejectReply) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectReply(new Error(`DevTools timed out: ${method}`))
      }, 5000)
      pending.set(id, message => {
        clearTimeout(timer)
        pending.delete(id)
        if (message.error) rejectReply(new Error(message.error.message))
        else resolveReply(message.result)
      })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  return { send, evaluate }
}

async function main() {
  const { apply } = await import(pathToFileURL(join(plugin, 'index.js')).href)
  dispose = apply({ effect: callback => callback(), on: () => () => {} }, {
    autoStart: false, autoMigrate: false, autoInstallElectron: false, eventForwarding: false,
    nativeTools: false, modelPath: model, startHidden: false, showOnAgentStart: true, clickThrough: true,
    alwaysOnTop: false, hideOnFullscreen: false, idleSeconds: 600,
  })
  const { server, webRuntime } = globalThis.__deepfish
  const originalLog = server.onLog
  server.onLog = entry => {
    if (entry.source === 'ui' || entry.source === 'electron') report.uiLogs.push(redact(String(entry.line)))
    originalLog(entry)
  }
  await until('isolated control server', () => server.port)
  const ticket = new URLSearchParams({ ticket: server.browserTicket })
  const info = await fetch(`${server.baseUrl}/pet/model/info?${ticket}`).then(response => response.json())
  assert.deepEqual([info.available, info.runtimeAvailable, info.manifest], [true, true, basename(model)])
  const modelQuery = new URLSearchParams({ ...Object.fromEntries(ticket), revision: info.revision })
  for (const [name, file, url] of [
    ['runtime', join(plugin, 'ui', 'mochi-runtime.js'), new URL('./mochi-runtime.js', server.uiUrl)],
    ['manifest', model, `${server.baseUrl}/pet/model/${encodeURIComponent(info.manifest)}?${modelQuery}`],
  ]) {
    const response = await fetch(url)
    assert.equal(response.status, 200, name)
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(readFileSync(file)), `${name} bytes match the local asset`)
  }
  report.checks.assets = { runtime: true, model: info.manifest }
  const inputs = []
  const originalInput = server.onInput
  server.onInput = input => { inputs.push(input); originalInput(input) }

  const env = {
    ...process.env, TEMP: home, TMP: home, APPDATA: home, LOCALAPPDATA: home, DEEPFISH_DEVTOOLS: '1',
    DEEP_PET_PRELOAD: join(plugin, 'desktop', 'preload.js'),
    DEEP_PET_CONTROL_URL: server.baseUrl, DEEP_PET_CONTROL_TOKEN: server.token,
    DEEP_PET_NONCE: server.nonce, DEEP_PET_HOST_PID: String(process.pid),
    DEEP_PET_CONTROL_FILE: join(home, 'deepfish', 'control.json'),
    DEEP_PET_WINDOW_STATE: join(home, 'deepfish', 'data', 'window-state.json'),
    DEEP_PET_CONFIG: JSON.stringify({ size: { width: 420, height: 600 } }),
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_FORCE_IS_PACKAGED
  const switches = [`--user-data-dir=${electronHome}`, '--remote-debugging-port=0',
    '--enable-logging', `--log-file=${join(home, 'chromium.log')}`]
  if (!chromiumSandbox) switches.push('--no-sandbox')
  if (!gpuSandbox) switches.push('--disable-gpu-sandbox')
  if (softwareWebgl) switches.push('--disable-gpu', '--use-angle=swiftshader', '--enable-unsafe-swiftshader')
  child = spawn(electron, [...switches, join(plugin, 'desktop')], { cwd: home, env, stdio: 'ignore', windowsHide: true })
  child.on('error', error => { exit = { error: error.message } })
  child.on('exit', (code, signal) => { exit = { code, signal } })
  report.electronPid = child.pid

  const activePort = join(electronHome, 'DevToolsActivePort')
  const port = await until('Electron DevTools port', () => {
    if (existsSync(activePort)) return Number(readFileSync(activePort, 'utf8').split(/\r?\n/, 1)[0])
  })
  const targets = () => fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2500) }).then(response => response.json())
  const target = await until('plugin desktop document', async () => (await targets()).find(value => value.type === 'page' && value.url.split('?')[0] === server.uiUrl))
  report.checks.desktopTarget = { hostHandshake: server.helloSeen, found: true }
  const { send, evaluate } = await connect(target)
  const modelInfo = await evaluate(`(async () => {
    const query = new URLSearchParams(location.search);
    const response = await fetch('/pet/model/info?' + query);
    if (!response.ok) return { status: response.status };
    const { available, runtimeAvailable, manifest } = await response.json();
    return { available, runtimeAvailable, manifest };
  })()`)
  report.checks.modelInfo = modelInfo
  assert.deepEqual(modelInfo, { available: true, runtimeAvailable: true, manifest: basename(model) })

  const probe = `(() => {
    const canvas = document.querySelector('#model-stage');
    if (!document.body.classList.contains('model-active')) return null;
    const gl = canvas.getContext('webgl2');
    const rect = canvas.getBoundingClientRect();
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    if (!width || !height || !rect.width || !rect.height) return null;
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const alpha = (x, y) => pixels[(y * width + x) * 4 + 3];
    const at = (x, y) => ({ x: rect.left + (x + 0.5) * rect.width / width,
      y: rect.bottom - (y + 0.5) * rect.height / height });
    let transparent = 0, solid = 0, partial = 0, best = Infinity, hit;
    for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
      const a = alpha(x, y);
      if (a === 0) transparent += 1;
      else if (a >= 240) solid += 1;
      else partial += 1;
      if (a < 240 || x < 12 || x >= width - 12 || y < 12 || y >= height - 12) continue;
      const distance = Math.hypot(x / width - 0.5, y / height - 0.55);
      if (distance >= best || Math.min(alpha(x - 8, y), alpha(x + 8, y), alpha(x, y - 8), alpha(x, y + 8)) < 240) continue;
      best = distance;
      hit = at(x, y);
    }
    if (!hit) return null;
    return { width, height, solid, transparent, partial, hit,
      corners: [alpha(0, 0), alpha(width - 1, 0), alpha(0, height - 1), alpha(width - 1, height - 1)],
      empty: { x: 8, y: 8 }, alphaBuffer: gl.getContextAttributes().alpha,
      desktop: document.body.classList.contains('desktop-layout'), officialCorePresent: !!globalThis.Live2DCubismCore,
      vectorOpacity: getComputedStyle(document.querySelector('#stage')).opacity,
      modelOpacity: getComputedStyle(canvas).opacity,
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      preload: typeof window.petAPI?.boot === 'function', node: typeof globalThis.require,
    };
  })()`
  const pixels = await until('a painted MochiView WebGL frame', () => evaluate(probe), 28000)
  report.checks.surface = pixels
  assert.equal(pixels.desktop, true)
  assert.equal(pixels.preload, true)
  assert.equal(pixels.node, 'undefined')
  assert.equal(pixels.officialCorePresent, false)
  assert.equal(pixels.alphaBuffer, true)
  assert.match(pixels.bodyBackground, /rgba\(0, 0, 0, 0\)/)
  assert.equal(pixels.vectorOpacity, '0')
  assert.equal(pixels.modelOpacity, '1')
  assert.ok(pixels.transparent > 100 && pixels.solid > 100 && pixels.partial > 100)
  assert.ok(pixels.corners.includes(0), 'at least one canvas corner remains transparent')
  await until('visible desktop window', () => server.lastState?.surface === 'desktop' && server.lastState?.visible)
  report.checks.window = { bounds: server.lastState.bounds, scaleFactor: server.lastState.scaleFactor }
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(home, 'window.png'), Buffer.from(data, 'base64'))

  const mouse = (type, point, extra = {}) => send('Input.dispatchMouseEvent', { type, ...point, ...extra })
  async function click(point, button = 'left', hold = 0) {
    await mouse('mouseMoved', point)
    await mouse('mousePressed', point, { button, buttons: button === 'left' ? 1 : 2, clickCount: 1 })
    if (hold) await delay(hold)
    await mouse('mouseReleased', point, { button, clickCount: 1 })
  }
  await mouse('mouseMoved', pixels.hit)
  await until('opaque-pixel hover makes native window interactive', () => server.lastState?.interactive === true, 7500)
  await click(pixels.hit)
  const tap = await until('opaque-pixel tap reaches the Host', () => inputs.find(input => input.action === 'tap'))
  await click(pixels.hit, 'right', 550)
  const stroke = await until('right hold reaches the Host as a completed stroke', () => inputs.find(input => input.action === 'stroke' && input.done))
  assert.ok(!(await targets()).some(value => value.url === 'deepfish-menu://popup/menu.html'))
  await mouse('mouseMoved', pixels.empty)
  await until('transparent hover restores window click-through', () => server.lastState?.interactive === false, 7500)
  await click(pixels.empty)
  await delay(350)
  assert.equal(inputs.filter(input => input.action === 'tap').length, 1)
  report.checks.input = { tap: tap.zone, stroke: stroke.zone, transparentClickIgnored: true, nativeInteractiveTransitions: true }

  await click(pixels.hit, 'right')
  const menu = await until('native context menu BrowserWindow', async () => (await targets()).find(value => value.url === 'deepfish-menu://popup/menu.html'))
  const menuClient = await connect(menu)
  const menuText = await until('context menu renders', async () => {
    const text = await menuClient.evaluate("document.querySelector('.deepfish-context-menu')?.textContent");
    return text?.includes('窗口大小') && text.includes('锁定位置') && true;
  })
  report.checks.nativeMenu = menuText
  await evaluate('window.petAPI.closeContextMenu()')
  await until('native context menu closes', async () => !(await targets()).some(value => value.id === menu.id))

  webRuntime.bubble('真实桌面烟测', 10)
  await until('Host bubble appears in the real DOM', () => evaluate("document.querySelector('#bubble-revealed').textContent.includes('真实桌面烟测')"))
  const close = await evaluate(`(() => { const r = document.querySelector('#bubble-close').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`)
  await click(close)
  await until('bubble can be dismissed through desktop pointer input', () => evaluate("document.querySelector('#bubble').classList.contains('hidden')"))
  report.checks.bubble = true

  await webRuntime.call('hide')
  await until('Mochi2D desktop enters standby', () => evaluate("document.body.classList.contains('standby')"))
  await webRuntime.call('show')
  await until('Mochi2D desktop recovers a visible model', async () => {
    if (await evaluate("document.body.classList.contains('standby')")) return false
    return evaluate(probe)
  })
  report.checks.hideAndShow = true

  const stopped = new Promise(resolveExit => child.once('exit', resolveExit))
  await evaluate('window.petAPI.shutdown()').catch(() => {})
  await Promise.race([stopped, delay(6000, undefined, { ref: false })])
  assert.equal(exit?.code, 0, 'Electron must shut down cleanly')
  report.ok = true
}

try {
  await main()
} catch (error) {
  report.error = redact(error.stack ?? String(error))
  process.exitCode = 1
} finally {
  for (const socket of sockets) socket.close()
  if (child?.pid && !exit) child.kill()
  dispose?.()
  report.exit = exit
  writeFileSync(join(home, 'report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
}
