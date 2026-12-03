/**
 * 插件装配集成测试（假 Cordis 上下文）。
 *
 * 不联网、不装 Electron：验证 apply() 在 DSH 里真的会
 *   1. 注册 16 个原生工具；
 *   2. 挂上事件桥的订阅；
 *   3. 起控制通道并写 control.json；
 *   4. 在没有运行时的情况下进入 `runtime-unavailable`（而不是抛异常、卡住
 *      或阻塞 DSH 启动）；
 *   5. 卸载时把订阅/定时器/服务都收干净。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'

/** 假 Cordis 上下文：够 apply() 用的那几样。 */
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
    effect(execute, label) {
      const dispose = execute()
      effects.push({ dispose, label })
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    get() {
      return undefined
    },
  }
  return ctx
}

/** 造一个带 tools 服务的 ctx。 */
function ctxWithTools() {
  const ctx = fakeCtx()
  ctx.tools = {
    register(definition) {
      ctx.tools._registered.push(definition)
      return () => {
        const index = ctx.tools._registered.indexOf(definition)
        if (index >= 0) ctx.tools._registered.splice(index, 1)
      }
    },
    _registered: [],
  }
  return ctx
}

/** 等条件成立（带超时）。 */
async function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

test('apply 装配：工具、事件、控制通道、运行时状态、卸载清理', async () => {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-plugin-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = base
  const ctx = ctxWithTools()
  let dispose = null
  try {
    dispose = apply(ctx, {
      autoStart: true,
      autoMigrate: false,
      autoInstallElectron: false,
      eventForwarding: true,
      nativeTools: true,
      startHidden: true,
    })

    // 2) 事件桥订阅
    assert.ok(await waitFor(() => ctx.handlers.has('tools/pre-execute')), '应该订阅 tools/pre-execute')
    for (const event of ['agent/created', 'agent/inbox/inserted', 'agent/turn-stopping', 'agent/error', 'session/event', 'subagent/end', 'tools/result', 'approval/request', 'user-questions/request']) {
      assert.ok(ctx.handlers.has(event), `应该订阅 ${event}`)
    }

    // 1) 工具注册
    assert.ok(await waitFor(() => ctx.tools._registered.length === 16), `应该注册 16 个工具，实际 ${ctx.tools._registered.length}`)
    const names = ctx.tools._registered.map((definition) => definition.name)
    assert.ok(names.includes('say'))
    assert.ok(names.includes('get_state'))

    // 3) 控制通道
    assert.ok(await waitFor(() => existsSync(join(base, 'deepfish', 'control.json'))), '应该写出 control.json')
    const control = JSON.parse(readFileSync(join(base, 'deepfish', 'control.json'), 'utf8'))
    assert.equal(control.state, 'running')
    assert.match(control.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.ok(control.token.length >= 32)

    // 4) 没有 Electron 时**自动落到浏览器显示**（不是失败，也不是干等）
    const supervisor = globalThis.__deepfish?.supervisor
    assert.ok(supervisor, '应该暴露诊断入口')
    assert.ok(
      await waitFor(() => supervisor.state.phase === 'running' || ['runtime-unavailable', 'failed'].includes(supervisor.state.phase)),
      `运行时应该跑起来或明确不可用，实际 ${supervisor.state.phase}`,
    )
    // 本机 autoInstallElectron=false 且没有 Electron → 走浏览器兜底
    assert.equal(supervisor.state.display, 'browser', '没有 Electron 时应该退回浏览器显示')
    assert.equal(supervisor.state.mode, 'web', '没有原生运行时应该用内置 JS 运行时')
    assert.match(supervisor.state.browserUrl ?? '', /browser=1/)
    // 地址要落到磁盘，用户点开就能看
    assert.ok(await waitFor(() => existsSync(join(base, 'deepfish', 'data', 'pet-url.txt'))), '应该写出 pet-url.txt')
    const petUrl = readFileSync(join(base, 'deepfish', 'data', 'pet-url.txt'), 'utf8')
    assert.match(petUrl, /index\.html\?ticket=/)

    // 诊断报告
    const result = await globalThis.__deepfish.diagnose()
    assert.ok(existsSync(result.report))
    assert.match(result.summary, /状态/)

    // 5) 卸载：Cordis 卸载插件时会跑 apply() 返回的 disposer，再收掉 ctx.effect 注册的东西
    dispose()
    dispose = null
    for (const effect of ctx.effects) {
      try {
        effect.dispose?.()
      } catch { /* ignore */ }
    }
    assert.ok(await waitFor(() => ctx.handlers.size === 0), `卸载后不应该残留订阅，实际还留着 ${[...ctx.handlers.keys()].join(',')}`)
  } finally {
    try {
      if (dispose) dispose()
    } catch { /* ignore */ }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    // 给异步清理一点时间
    await new Promise((resolve) => setTimeout(resolve, 200))
    rmSync(base, { recursive: true, force: true })
    delete globalThis.__deepfish
  }
})

test('autoStart=false 时不启动任何进程', async () => {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-plugin2-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = base
  const ctx = ctxWithTools()
  try {
    const dispose = apply(ctx, { autoStart: false, autoMigrate: false, autoInstallElectron: false })
    await waitFor(() => globalThis.__deepfish?.supervisor?.state?.phase === 'stopped')
    assert.equal(globalThis.__deepfish.supervisor.state.phase, 'stopped')
    assert.equal(ctx.tools._registered.length, 16, '待机也要注册工具，叫她才有入口')
    dispose()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await new Promise((resolve) => setTimeout(resolve, 200))
    rmSync(base, { recursive: true, force: true })
    delete globalThis.__deepfish
  }
})

test('autoStart=false：第一次叫她（say）才拉起运行时', async () => {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-plugin3-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = base
  const ctx = ctxWithTools()
  let dispose = null
  try {
    dispose = apply(ctx, { autoStart: false, autoMigrate: false, autoInstallElectron: false })
    assert.ok(await waitFor(() => ctx.tools._registered.length === 16), '待机也要注册 16 个工具')
    const supervisor = globalThis.__deepfish?.supervisor
    assert.ok(supervisor, '应该暴露诊断入口')
    assert.equal(supervisor.state.phase, 'stopped', '加载阶段不应该启动')

    const say = ctx.tools._registered.find((definition) => definition.name === 'say')
    assert.ok(say && typeof say.execute === 'function', 'say 工具要能执行')
    await say.execute({ text: '在吗' }, {})

    assert.ok(
      await waitFor(() => ['running', 'runtime-unavailable', 'failed'].includes(supervisor.state.phase)),
      `叫她之后应该起来或明确不可用，实际 ${supervisor.state.phase}`,
    )
    assert.notEqual(supervisor.state.phase, 'stopped', '叫过她之后不该还是 stopped')
  } finally {
    try {
      if (dispose) dispose()
    } catch { /* ignore */ }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await new Promise((resolve) => setTimeout(resolve, 200))
    rmSync(base, { recursive: true, force: true })
    delete globalThis.__deepfish
  }
})
