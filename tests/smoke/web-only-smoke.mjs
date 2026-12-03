#!/usr/bin/env node
/**
 * 「零 exe」烟测：**不需要 Electron、不需要 FishPet.exe、不需要 .NET、不需要模型**。
 *
 * 它做的事和插件在真实机器上做的一模一样：
 *   1. 用零食 DSH_HOME 跑一遍插件的 apply()（假 Cordis 上下文）；
 *   2. 等运行时落到浏览器显示（本机 Electron 起不来时插件本来就这么兜底）；
 *   3. 用 HTTP 拉那页面，确认 HTML/JS 都在；
 *   4. 通过注册好的 `say` 工具说一句话，再从 UI 事件流里确认页面能收到气泡；
 *   5. 拉一次状态，确认模式是 web、能力描述诚实。
 *
 * 用法：node tests/smoke/web-only-smoke.mjs
 * 产物：<workspace>/deepfish-smoke/web-only.json
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { apply } from '../../index.js'

const outDir = resolve(import.meta.dirname, '..', '..', '..', 'deepfish-smoke')
mkdirSync(outDir, { recursive: true })

const report = { ok: false, steps: [], startedAt: new Date().toISOString() }
/** 记一步。 */
function step(name, detail) {
  report.steps.push({ name, detail, at: Date.now() })
  console.log('[web-smoke]', name, detail === undefined ? '' : JSON.stringify(detail))
}

/** 假 Cordis 上下文：够 apply() 用。 */
function fakeCtx() {
  const handlers = new Map()
  const effects = []
  const ctx = {
    handlers,
    effects,
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    effect(execute) {
      const dispose = execute()
      effects.push(dispose)
      return () => dispose?.()
    },
    get: () => undefined,
    tools: {
      registered: [],
      register(definition) {
        ctx.tools.registered.push(definition)
        return () => {
          const index = ctx.tools.registered.indexOf(definition)
          if (index >= 0) ctx.tools.registered.splice(index, 1)
        }
      },
    },
  }
  return ctx
}

/** 等条件成立。 */
async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
  }
  throw new Error(`等不到：${label}`)
}

const home = mkdtempSync(join(tmpdir(), 'deepfish-webonly-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home
const ctx = fakeCtx()
let dispose = null

try {
  // Electron 不允许下载、也没有运行时 → 插件应该自动走浏览器显示
  dispose = apply(ctx, {
    autoStart: true,
    autoMigrate: false,
    autoInstallElectron: false,
    displayMode: 'auto',
    runtimeMode: 'web',
    eventForwarding: true,
    nativeTools: true,
    startHidden: false,
  })
  step('apply', '插件已装配')

  const supervisor = globalThis.__deepfish?.supervisor
  await waitFor(() => supervisor?.state, 15000, 'supervisor 状态')
  await waitFor(() => supervisor.state.phase === 'running', 20000, '运行时进入 running')
  step('mode', { mode: supervisor.state.mode, display: supervisor.state.display, phase: supervisor.state.phase })
  if (supervisor.state.display !== 'browser') throw new Error(`期望浏览器显示，实际 ${supervisor.state.display}`)
  if (supervisor.state.mode !== 'web') throw new Error(`期望 web 模式，实际 ${supervisor.state.mode}`)

  const browserUrl = supervisor.state.browserUrl
  if (!browserUrl) throw new Error('没有浏览器地址')
  step('browser-url', browserUrl.replace(/ticket=[0-9a-f]+/, 'ticket=***'))

  // 页面本体
  const page = await fetch(browserUrl)
  const html = await page.text()
  if (page.status !== 200) throw new Error(`页面 HTTP ${page.status}`)
  if (!html.includes('web-character.js')) throw new Error('页面没引用 web-character.js')
  step('page', { status: page.status, bytes: html.length })

  // 页面脚本能取到（语法由 node --check 兜过，这里只验存在与可访问）
  const base = browserUrl.replace(/\/[0-9a-f]+\/index\.html.*$/, '')
  const prefix = /(\/[0-9a-f]{16})\/index\.html/.exec(browserUrl)?.[1]
  if (!prefix) throw new Error('页面前缀不对')
  const script = await fetch(`${base}${prefix}/web-character.js`)
  if (script.status !== 200) throw new Error(`web-character.js HTTP ${script.status}`)
  step('assets', { 'web-character.js': script.status })

  // 通过注册好的工具说话 → 页面应该能从 UI 事件流里收到气泡
  const say = ctx.tools.registered.find((definition) => definition.name === 'say')
  if (!say) throw new Error('say 没注册')
  const ticket = /ticket=([0-9a-f]+)/.exec(browserUrl)?.[1]
  const before = await (await fetch(`${base}/pet/ui-events?since=0&ticket=${ticket}`)).json()
  const since = before.events.at(-1)?.id ?? 0
  await say.execute({ text: '零 exe 模式也能说话' }, {})
  const after = await (await fetch(`${base}/pet/ui-events?since=${since}&ticket=${ticket}`)).json()
  const bubble = after.events.find((event) => event.type === 'bubble')
  if (!bubble || !bubble.text.includes('零 exe')) throw new Error(`没收到气泡：${JSON.stringify(after.events)}`)
  step('bubble', bubble.text)

  // 状态工具：应该如实说自己是 web
  const getState = ctx.tools.registered.find((definition) => definition.name === 'get_state')
  const value = await getState.execute({}, {})
  const state = JSON.parse(value.content[0].text)
  if (state.mode !== 'web') throw new Error('get_state 模式不对')
  if (state.capabilities.live2d !== false) throw new Error('能力描述不诚实')
  step('state', { mode: state.mode, capabilities: state.capabilities })

  const petUrlFile = join(home, 'deepfish', 'data', 'pet-url.txt')
  await waitFor(() => existsSync(petUrlFile), 5000, 'pet-url.txt')
  if (!readFileSync(petUrlFile, 'utf8').includes('index.html')) throw new Error('pet-url.txt 内容不对')
  step('pet-url.txt', '写好了')

  report.ok = true
} catch (error) {
  report.error = error?.message ?? String(error)
  console.error('[web-smoke] 失败：', report.error)
} finally {
  try {
    dispose?.()
  } catch { /* ignore */ }
  for (const effect of ctx.effects) {
    try {
      effect?.()
    } catch { /* ignore */ }
  }
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 300))
  writeFileSync(join(outDir, 'web-only.json'), JSON.stringify(report, null, 2))
  console.log('\n=== WEB-ONLY SMOKE ===')
  console.log(JSON.stringify({ ok: report.ok, steps: report.steps.length, error: report.error }, null, 2))
  try {
    rmSync(home, { recursive: true, force: true })
  } catch { /* ignore */ }
  process.exit(report.ok ? 0 : 1)
}
