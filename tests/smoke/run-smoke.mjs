#!/usr/bin/env node
/**
 * 烟测：真的把 Electron 拉起来，把真实格式的 L2DF 帧送进去，截一张图证明
 * 「插件 → 控制通道 → 二进制帧 → WebGL 画布 → 透明窗口」这条链路是通的。
 *
 * 这里**不**依赖 Live2D SDK、模型或 .NET：帧由这个脚本按 L2DF 协议直接生成
 * （预乘 BGRA、带软边 Alpha），和 l2d-render.exe 输出的字节格式一模一样。
 *
 * 用法：
 *   node tests/smoke/run-smoke.mjs [--keep] [--reuse-electron]
 *
 * 产物：<workspace>/deepfish-smoke/out/window.png、smoke.json、runner.json
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ControlServer } from '../../src/control-server.js'
import { FrameHub } from '../../src/frame-hub.js'
import { ensureElectron } from '../../src/electron-provisioner.js'
import { createLogger } from '../../src/logging.js'
import { directories, pluginPaths } from '../../src/paths.js'
import { detectIntegrity } from '../../src/diagnostics.js'

const root = resolve(import.meta.dirname, '..', '..')
const keep = process.argv.includes('--keep')
const outDir = join(root, '..', 'deepfish-smoke', 'out')
const homeDir = join(root, '..', 'deepfish-smoke', 'home')
const dataDir = join(homeDir, 'deepfish', 'data')
const logsDir = join(homeDir, 'deepfish', 'logs')
mkdirSync(outDir, { recursive: true })
mkdirSync(dataDir, { recursive: true })
mkdirSync(logsDir, { recursive: true })

const logger = createLogger({ dir: logsDir, level: 'debug', file: 'smoke.log', tag: 'smoke', console: true })
// 让所有路径都落在烟测自己的 DSH_HOME 里，绝不碰用户真实数据
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = homeDir
const dirs = directories({})
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

const report = { steps: [], ok: false, startedAt: new Date().toISOString() }
/** 记一步。 */
function step(name, detail) {
  report.steps.push({ name, detail, at: Date.now() })
  logger.info('SMOKE', name, detail ?? '')
}

const hub = new FrameHub({ log: logger })
const uiEvents = []
const server = new ControlServer({
  log: logger,
  frameHub: hub,
  uiDir: pluginPaths.ui,
  controlFile: dirs.control,
  getConfig: () => ({
    hostLeaseTimeoutMs: 120000,
    fps: 30,
    scale: 1,
    shape: 'small',
    startHidden: false,
    bubble_seconds: 0,
    bubble_scale: 1,
    clickThrough: true,
  }),
  nonce: 'smoke-nonce',
  onLog: (entry) => uiEvents.push(entry),
})

/**
 * 生成一帧「测试角色」：软边的椭圆 + 一只眼睛，预乘 BGRA。
 * 故意留透明边，用来验证 Alpha 命中与透明窗口都不出错。
 */
function makeFrame(width, height, tick) {
  const pixels = Buffer.alloc(width * height * 4)
  const cx = width / 2
  const cy = height / 2
  const rx = width * 0.32
  const ry = height * 0.36
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = (x - cx) / rx
      const dy = (y - cy) / ry
      const radius = Math.sqrt(dx * dx + dy * dy)
      if (radius > 1.06) continue
      // 边缘 2 像素做柔和过渡，模拟 Live2D 的软边
      const edge = Math.min(1, Math.max(0, (1.06 - radius) / 0.06))
      const alpha = Math.round(edge * 255 * 0.95)
      if (alpha <= 0) continue
      const shade = 0.55 + 0.45 * (1 - radius)
      const bob = Math.sin(tick / 6) * 0.05
      const r = Math.round(255 * shade)
      const g = Math.round((200 + bob * 200) * shade)
      const b = Math.round(150 * shade)
      const offset = (y * width + x) * 4
      // 预乘：颜色先乘 alpha/255
      pixels[offset] = Math.round((b * alpha) / 255)
      pixels[offset + 1] = Math.round((g * alpha) / 255)
      pixels[offset + 2] = Math.round((r * alpha) / 255)
      pixels[offset + 3] = alpha
    }
  }
  // 一只眼睛（不透明的深色），用来验证细节像素
  const eyeX = Math.round(cx - rx * 0.25)
  const eyeY = Math.round(cy - ry * 0.15)
  for (let y = -4; y <= 4; y += 1) {
    for (let x = -4; x <= 4; x += 1) {
      if (x * x + y * y > 16) continue
      const px = eyeX + x
      const py = eyeY + y
      if (px < 0 || py < 0 || px >= width || py >= height) continue
      const offset = (py * width + px) * 4
      pixels[offset] = 20
      pixels[offset + 1] = 30
      pixels[offset + 2] = 20
      pixels[offset + 3] = 255
    }
  }
  return pixels
}

let frameTimer = null
let tick = 0
const WIDTH = 360
const HEIGHT = 520
/** 开始按 30fps 推帧。 */
function startFrames() {
  if (frameTimer) return
  frameTimer = setInterval(() => {
    tick += 1
    hub.publish({ width: WIDTH, height: HEIGHT, pixels: makeFrame(WIDTH, HEIGHT, tick) })
  }, 33)
}

/** 主流程。 */
async function main() {
  const integrity = detectIntegrity()
  report.integrity = integrity
  if (integrity.low) {
    step('integrity', { level: integrity.level, sid: integrity.sid })
    logger.error('当前进程是低完整性（Low Mandatory Level）：Chromium/Electron 在这种令牌下会直接崩，'
      + '桌面窗口无法在此环境验证。请在普通终端（非沙箱工作区、非低权限）里重新运行本脚本。')
    report.error = 'low-integrity'
    writeFileSync(join(outDir, 'runner.json'), JSON.stringify(report, null, 2))
    await server.close()
    console.log('\n这一项没做成：当前会话是低完整性令牌，Electron 起不来。')
    console.log('请在普通 PowerShell 窗口里运行：')
    console.log(`  node "${join(root, 'tests', 'smoke', 'run-smoke.mjs')}"`)
    process.exit(3)
  }

  step('control-server', '启动控制通道')
  await server.listen()

  step('electron-provision', '解析/安装 Electron')
  const electron = await ensureElectron({
    config: { electronVersion: '39.8.10', autoInstallElectron: true },
    dirs,
    pluginRoot: pluginPaths.root,
    log: logger,
    onProgress: (progress) => {
      if (progress.phase === 'download' && progress.percent && progress.percent % 20 === 0) {
        logger.info('Electron 下载', progress.percent + '%', progress.detail)
      }
    },
  })
  if (!electron.ok) throw new Error(`Electron 不可用：${electron.reason}`)
  step('electron-ready', { exe: electron.exe, kind: electron.kind, source: electron.source, version: electron.version })

  startFrames()
  const env = {
    ...process.env,
    DEEP_PET_MAIN: join(pluginPaths.desktop, 'main.js'),
    DEEP_PET_PRELOAD: join(pluginPaths.desktop, 'preload.js'),
    DEEP_PET_UI_DIR: pluginPaths.ui,
    DEEP_PET_CONTROL_URL: server.baseUrl,
    DEEP_PET_CONTROL_TOKEN: server.token,
    DEEP_PET_NONCE: 'smoke-nonce',
    DEEP_PET_CONTROL_FILE: dirs.control,
    DEEP_PET_LEASE_TIMEOUT: '120000',
    DEEP_PET_DATA_DIR: dirs.data,
    DEEP_PET_CONFIG: JSON.stringify({
      scale: 1,
      opacity: 1,
      alwaysOnTop: true,
      clickThrough: true,
      startHidden: false,
      showOnAgentStart: false,
      hideOnFullscreen: false,
      bottomMode: false,
      bubbleScale: 1,
      fps: 30,
      size: { width: WIDTH, height: HEIGHT },
    }),
    DEEPFISH_VERBOSE: '1',
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_FORCE_IS_PACKAGED

  step('spawn-electron', electron.exe)
  // 这个环境里进程令牌是受限的：Chromium 自己的沙箱起不来（STATUS_BREAKPOINT）。
  // 生产路径由 RuntimeSupervisor 自动降级；烟测直接带上参数，省一次崩溃重试。
  const child = spawn(electron.exe, ['--no-sandbox', pluginPaths.desktop, `--smoke=${outDir}`], {
    env,
    stdio: 'ignore',
    windowsHide: true,
  })
  const exit = await new Promise((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise({ timeout: true }), 150000)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ code, signal, timeout: false })
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolvePromise({ error: error.message })
    })
  })
  step('electron-exit', exit)
  if (frameTimer) clearInterval(frameTimer)

  const png = join(outDir, 'window.png')
  const smokeJson = join(outDir, 'smoke.json')
  const result = {
    electron,
    exit,
    framesPublished: hub.stats().published,
    png: existsSync(png) ? { path: png, bytes: statSync(png).size } : null,
    smoke: existsSync(smokeJson) ? JSON.parse(readFileSync(smokeJson, 'utf8')) : null,
    uiLogs: uiEvents.slice(-40),
  }
  report.result = result
  report.ok = !!(result.png && result.png.bytes > 2000 && result.smoke?.firstFrameAt && result.framesPublished > 0)
  writeFileSync(join(outDir, 'runner.json'), JSON.stringify(report, null, 2))
  await server.close()
  console.log('\n=== SMOKE RESULT ===')
  console.log(JSON.stringify(report, null, 2))
  if (!keep) {
    // 保留产物，方便评审；只清 electron 下载缓存以外的临时内容由用户决定
  }
  process.exit(report.ok ? 0 : 1)
}

main().catch(async (error) => {
  logger.error('烟测失败', error?.message ?? error, error?.stack)
  report.error = error?.message ?? String(error)
  writeFileSync(join(outDir, 'runner.json'), JSON.stringify(report, null, 2))
  try {
    await server.close()
  } catch { /* ignore */ }
  process.exit(1)
})
