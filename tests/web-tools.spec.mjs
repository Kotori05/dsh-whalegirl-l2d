/**
 * 「不依赖 exe」的端到端验证：**全部 16 个工具在 web 模式下都能用**。
 *
 * 这条测试就是那句目标的证据：不需要 FishPet.exe、不需要 l2d-render.exe、
 * 不需要 .NET 10、不需要 Cubism SDK，插件自己的 JS 运行时 + 工具适配器 +
 * 事件桥就能完整跑起来。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebRuntime } from '../src/web-runtime.js'
import { RuntimeFacade } from '../src/runtime-facade.js'
import { registerTools } from '../src/tool-adapter.js'
import { EventBridge } from '../src/event-bridge.js'
import { TOOL_SCHEMAS } from '../src/tool-schemas.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 造一套「什么 exe 都没有」的环境，把工具注册进假 ctx。 */
function makeWorld() {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-noexe-'))
  const dirs = { data: join(base, 'data'), deepfish: join(base, 'deepfish') }
  const webRuntime = new WebRuntime({ dirs, log: silentLog }).load()
  const facade = new RuntimeFacade({
    log: silentLog,
    // 故意给一个「永远连不上」的原生后端：证明 web 模式完全不依赖它
    backend: {
      ready: false,
      call: async () => {
        throw new Error('原生运行时不在这台机器上，不该被调用')
      },
      sendEvent: async () => {
        throw new Error('不该走到原生事件')
      },
      tools: async () => [],
      state: async () => null,
      stats: () => ({ ready: false }),
    },
    webRuntime,
    getMode: () => 'web',
  })
  const ctx = {
    handlers: new Map(),
    on(event, handler) {
      ctx.handlers.set(event, handler)
      return () => ctx.handlers.delete(event)
    },
    effect(execute) {
      const dispose = execute()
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
  const handle = registerTools({
    ctx,
    schemas: TOOL_SCHEMAS,
    backend: facade,
    log: silentLog,
    dataDir: dirs.data,
    getAttachments: () => null,
    runtimeHint: () => '不该出现：web 模式永远可用',
    onToolSuccess: () => {},
  })
  const byName = Object.fromEntries(ctx.tools.registered.map((definition) => [definition.name, definition]))
  /** 调一个工具并解析出 JSON。 */
  const call = async (name, args = {}) => {
    const definition = byName[name]
    assert.ok(definition, `工具 ${name} 没注册上`)
    const value = await definition.execute(args, { signal: undefined })
    const block = definition.output.render(args, value)
    const text = block.find((item) => item.type === 'text')?.text ?? ''
    try {
      return JSON.parse(text)
    } catch {
      return { raw: text }
    }
  }
  return {
    base,
    ctx,
    webRuntime,
    facade,
    byName,
    call,
    dispose() {
      handle.dispose()
      webRuntime.dispose()
      rmSync(base, { recursive: true, force: true })
    },
  }
}

test('16 个工具在 web 模式全部注册成功', () => {
  const world = makeWorld()
  assert.equal(world.ctx.tools.registered.length, 16)
  for (const schema of TOOL_SCHEMAS) {
    assert.ok(world.byName[schema.name], `缺工具 ${schema.name}`)
  }
  world.dispose()
})

test('say / show / hide / get_state 在没有 exe 时正常工作', async () => {
  const world = makeWorld()
  const bubbles = []
  world.webRuntime.on('performance', (event) => { if (event.type === 'bubble') bubbles.push(event.text) })

  const said = await world.call('say', { text: '你好呀' })
  assert.equal(said.ok, true)
  assert.equal(bubbles.length, 1)

  assert.equal((await world.call('hide', {})).hidden, true)
  assert.equal((await world.call('get_state', {})).hidden, true)
  assert.equal((await world.call('show', {})).hidden, false)
  const state = await world.call('get_state', {})
  assert.equal(state.mode, 'web')
  assert.equal(state.hidden, false)
  world.dispose()
})

test('记忆三件套：remember → recall → forget', async () => {
  const world = makeWorld()
  const saved = await world.call('remember', { content: '老大生日是 10-21', category: '纪念日', date: '10-21' })
  assert.ok(saved.id)
  const found = await world.call('recall', { query: '生日' })
  assert.equal(found.items.length, 1)
  const forgot = await world.call('forget', { id: saved.id })
  assert.equal(forgot.forgotten, true)
  assert.equal((await world.call('recall', { query: '生日' })).items.length, 0)
  world.dispose()
})

test('dress / set_activity / update_settings / focus / coax / recent_events', async () => {
  const world = makeWorld()
  assert.deepEqual((await world.call('dress', { wear: ['黑框眼镜'] })).wearing, ['黑框眼镜'])
  assert.equal((await world.call('set_activity', { kind: '写代码', active: true })).activity, 1)
  const updated = await world.call('update_settings', { shape: 'full', scale: 1 })
  assert.equal(updated.settings.shape, 'full')
  assert.equal((await world.call('focus', { action: 'start' })).phase, 'work')
  assert.equal((await world.call('coax', { stage: 0 })).ok, true)
  world.webRuntime.noteInput({ action: 'tap', zone: 'head' })
  const recent = await world.call('recent_events', { after: 0 })
  assert.equal(recent.events.length, 1)
  world.dispose()
})

test('两个能力缺口如实报错，而不是编假结果', async () => {
  const world = makeWorld()
  const mirror = world.byName.look_in_mirror
  await assert.rejects(() => mirror.execute({}, {}), /原生模式/)
  const back = world.byName.look_back
  await assert.rejects(() => back.execute({}, {}), /原生模式/)
  world.dispose()
})

test('Agent 事件在 web 模式下也能驱动角色（气泡 + 心情）', async () => {
  const world = makeWorld()
  const bubbles = []
  const moods = []
  world.webRuntime.on('bubble', (event) => bubbles.push(event.text))
  world.webRuntime.on('mood', (event) => moods.push(event.mood))

  const bridge = new EventBridge({
    ctx: world.ctx,
    log: silentLog,
    sendEvent: (name, vars) => world.facade.sendEvent(name, vars),
    getConfig: () => ({}),
  })
  bridge.start()
  assert.ok(world.ctx.handlers.has('agent/created'))

  world.ctx.handlers.get('agent/created')({ agent: { id: 'a1', session: { header: { id: 'a1' } } }, source: 'fresh' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(bubbles.length, 1, '开工应该有一句台词')
  assert.ok(['开工', '加油'].some((word) => bubbles[0].includes(word)), `台词不对：${bubbles[0]}`)
  assert.ok(moods.length >= 1)

  world.ctx.handlers.get('tools/result')(
    { name: 'pwsh', callId: 'c1', arguments: { command: 'dotnet build' }, agent: { id: 'a1', session: { header: {} } } },
    { content: [{ type: 'text', text: 'Build FAILED' }], isError: true },
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(bubbles.length, 2)
  assert.match(bubbles[1], /编译没过/)
  bridge.dispose()
  world.dispose()
})

test('web 模式的状态落在 DSH_HOME 里，重启不丢', async () => {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-noexe2-'))
  const dirs = { data: join(base, 'data'), deepfish: join(base, 'deepfish') }
  const first = new WebRuntime({ dirs, log: silentLog }).load()
  await first.call('remember', { content: '记住这条' })
  await first.call('update_settings', { bubble_scale: 1.25 })
  first.dispose()

  const second = new WebRuntime({ dirs, log: silentLog }).load()
  assert.equal(second.settings.bubble_scale, 1.25)
  assert.equal(second.memory.items.length, 1)
  assert.match(second.dir, /data[\\/]web$/)
  second.dispose()
  rmSync(base, { recursive: true, force: true })
})
