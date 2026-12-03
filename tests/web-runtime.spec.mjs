/**
 * 纯 JS 运行时（不依赖 exe）测试。
 *
 * 覆盖三块：
 *   1. 运行时选择：有 exe 用 exe，没有就自动退回 web；
 *   2. WebRuntime 的工具语义：说话、显隐、状态、穿戴、记忆、设置、事件；
 *   3. RuntimeFacade 路由：web 走内置、native 走 HTTP。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebRuntime, fill, lineFor } from '../src/web-runtime.js'
import { RuntimeFacade } from '../src/runtime-facade.js'
import { buildRuntimeSelection, selectRuntimeMode } from '../src/runtime-supervisor.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 造一套临时目录 + 可选的“伪 exe”。 */
function makeEnv(options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-web-'))
  const dirs = { data: join(base, 'data'), deepfish: join(base, 'deepfish') }
  mkdirSync(dirs.data, { recursive: true })
  mkdirSync(join(dirs.deepfish, 'bin'), { recursive: true })
  const paths = {
    headless: join(dirs.deepfish, 'bin', 'DeepFish.Runtime.exe'),
    renderer: join(dirs.deepfish, 'renderer', 'build', 'Release', 'l2d-render.exe'),
    model: join(dirs.deepfish, 'model', '大肥鱼.model3.json'),
    base,
  }
  if (options.headless) {
    mkdirSync(join(dirs.deepfish, 'bin'), { recursive: true })
    writeFileSync(paths.headless, 'MZ')
  }
  if (options.renderer) {
    mkdirSync(join(dirs.deepfish, 'renderer', 'build', 'Release'), { recursive: true })
    writeFileSync(paths.renderer, 'MZ')
  }
  if (options.model) {
    mkdirSync(join(dirs.deepfish, 'model'), { recursive: true })
    writeFileSync(paths.model, '{}')
  }
  return { base, dirs, paths }
}

/** 取工具结果里的 JSON。 */
function valueOf(result) {
  const block = result.content.find((item) => item.type === 'text')
  return JSON.parse(block.text)
}

test('运行时选择：有 headless 就用 full', () => {
  const env = makeEnv({ headless: true })
  const selected = selectRuntimeMode({}, env.paths)
  assert.equal(selected.mode, 'full')
  rmSync(env.base, { recursive: true, force: true })
})

test('运行时选择：什么都没有 → web（不依赖 exe）', () => {
  const env = makeEnv()
  const selected = selectRuntimeMode({}, env.paths)
  assert.equal(selected.mode, 'web')
  assert.match(selected.reason, /不需要 exe/)
  rmSync(env.base, { recursive: true, force: true })
})

test('运行时选择：有渲染器+模型 → web 但画面走帧（frames 必须传到 supervisor）', () => {
  const env = makeEnv({ renderer: true, model: true })
  try {
    const selected = selectRuntimeMode({}, env.paths)
    assert.equal(selected.mode, 'web', '工具仍走内置 JS 运行时')
    assert.equal(selected.frames, true, '画面要走渲染器帧')
    // 回归：buildRuntimeSelection 不能把 frames 丢掉
    //（曾经丢掉 → browserUrl 少了 &frames=1 → 页面退成矢量角色）
    const selection = buildRuntimeSelection({}, env.paths)
    assert.equal(selection.frames, true, 'buildRuntimeSelection 必须保留 frames')
    assert.equal(selection.renderer, env.paths.renderer)
    assert.equal(selection.mode, 'web')
  } finally {
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('运行时选择：runtimeMode=web 强制 web，即使有 exe', () => {
  const env = makeEnv({ headless: true })
  assert.equal(selectRuntimeMode({ runtimeMode: 'web' }, env.paths).mode, 'web')
  rmSync(env.base, { recursive: true, force: true })
})

test('运行时选择：runtimeMode=native 但没有 exe → none（明确报错，不静默降级）', () => {
  const env = makeEnv()
  const selected = selectRuntimeMode({ runtimeMode: 'native' }, env.paths)
  assert.equal(selected.mode, 'none')
  assert.match(selected.reason, /native/)
  rmSync(env.base, { recursive: true, force: true })
})

test('运行时选择：有渲染器+模型 → web 运行时 + Live2D 帧（工具不丢）', () => {
  const env = makeEnv({ renderer: true, model: true })
  const selected = selectRuntimeMode({}, env.paths)
  assert.equal(selected.mode, 'web', '工具仍走内置 JS 运行时')
  assert.equal(selected.frames, true, '画面应该走渲染器的 L2DF 帧')
  assert.match(selected.reason, /Live2D/)
  rmSync(env.base, { recursive: true, force: true })
})

test('运行时选择：runtimeMode=renderer 强制「只有画面、没有工具」', () => {
  const env = makeEnv({ renderer: true, model: true })
  const selected = selectRuntimeMode({ runtimeMode: 'renderer' }, env.paths)
  assert.equal(selected.mode, 'renderer')
  assert.equal(selected.frames, true)
  rmSync(env.base, { recursive: true, force: true })
})

test('运行时选择：有渲染器但没模型 → 退回矢量角色（不硬上）', () => {
  const env = makeEnv({ renderer: true })
  const selected = selectRuntimeMode({}, env.paths)
  assert.equal(selected.mode, 'web')
  assert.ok(!selected.frames)
  rmSync(env.base, { recursive: true, force: true })
})

test('台词模板填充', () => {
  assert.equal(fill('一共 {total} 步，先做「{step}」', { total: '3', step: '编译' }), '一共 3 步，先做「编译」')
  assert.equal(fill('没有占位符', { a: 'b' }), '没有占位符')
  assert.ok(lineFor('完成'))
  assert.equal(lineFor('不存在的事件'), null)
})

test('WebRuntime：说话会推气泡', () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const bubbles = []
  runtime.on('performance', (event) => { if (event.type === 'bubble') bubbles.push(event.text) })
  return runtime.call('say', { text: '第一句\n第二句' }).then((result) => {
    assert.deepEqual(valueOf(result), { ok: true, lines: 2 })
    assert.equal(bubbles.length, 1)
    assert.match(bubbles[0], /第一句/)
    runtime.dispose()
    rmSync(env.base, { recursive: true, force: true })
  })
})

test('带动作的 say 唤醒桌宠，首句气泡可关闭并进入下一句', async (t) => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  t.after(() => { runtime.dispose(); rmSync(env.base, { recursive: true, force: true }) })
  await runtime.call('update_settings', { bubble_seconds: -1 })
  const events = []
  const visible = []
  runtime.on('performance', (event) => events.push(event))
  runtime.on('hidden', (event) => visible.push(event.value))
  await runtime.call('say', { text: '〔歪头:右〕第一句\n〔点头〕第二句' })
  assert.deepEqual(visible, [false])
  const first = events.find((event) => event.type === 'bubble')
  assert.equal(first.text, '第一句')
  assert.equal(first.holdMs, null)
  assert.ok(events.some((event) => event.commands?.some((command) => command.startsWith('set FaceAngleZ '))))
  const second = new Promise((resolve) => {
    runtime.on('performance', (event) => { if (event.type === 'bubble' && event.performanceId !== first.performanceId) resolve(event) })
  })
  runtime.noteInput({ action: 'dismiss-bubble', performanceId: first.performanceId })
  const next = await second
  assert.equal(next.text, '第二句')
  assert.ok(events.some((event) => event.type === 'bubble-clear' && event.performanceId === first.performanceId))
  runtime.noteInput({ action: 'dismiss-bubble', performanceId: first.performanceId })
  assert.equal(runtime.performance.caption, next.performanceId)
  assert.deepEqual(runtime.state().recent, [])
})

test('命名工作配饰与持久穿戴相互独立', async (t) => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  t.after(() => { runtime.dispose(); rmSync(env.base, { recursive: true, force: true }) })
  await runtime.call('set_activity', { kind: '读文章', active: true })
  await runtime.call('set_activity', { kind: '写代码', active: true })
  assert.deepEqual(runtime.temporaryOutfit, ['黑框眼镜'])
  await runtime.call('set_activity', { kind: '读文章', active: false })
  assert.deepEqual(runtime.temporaryOutfit, ['黑框眼镜'])
  await runtime.call('dress', { wear: ['单片眼镜'] })
  assert.deepEqual(runtime.temporaryOutfit, [])
  await runtime.call('set_activity', { kind: '写代码', active: false })
  assert.deepEqual(runtime.state().wearing, ['单片眼镜'])
  const result = valueOf(await runtime.call('coax', { stage: 6, text: '认真加班' }))
  assert.equal(result.demo, '认真加班')
  assert.deepEqual(runtime.temporaryOutfit, [], '小剧场也不能叠戴另一副眼镜')
})

test('到空闲时间让小剧场出场，用户互动后清除临时道具', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog, random: () => 0 }).load()
  t.after(() => { runtime.dispose(); rmSync(env.base, { recursive: true, force: true }) })
  const events = []
  runtime.on('performance', (event) => events.push(event))
  await runtime.call('update_settings', { idle_seconds: 15 })
  runtime.performance.setEnabled(true)
  t.mock.timers.tick(15000)
  assert.deepEqual(events, [], '待命时不自行出场')
  await runtime.call('show')
  t.mock.timers.tick(15000)
  assert.ok(events.some(({ type, text }) => type === 'bubble' && text.includes('曲奇')))
  assert.deepEqual(runtime.temporaryOutfit, ['单片眼镜'])
  runtime.noteInput({ action: 'tap', zone: 'face' })
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
  assert.deepEqual(runtime.temporaryOutfit, [])
  assert.ok(events.some(({ type }) => type === 'bubble-clear'))
})

test('WebRuntime：show/hide 改状态并推事件', async () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const visible = []
  runtime.on('hidden', (event) => visible.push(event.value))
  await runtime.call('show', {})
  assert.equal(valueOf(await runtime.call('get_state', {})).hidden, false)
  await runtime.call('hide', {})
  assert.deepEqual(visible, [false, true])
  assert.equal(valueOf(await runtime.call('get_state', {})).hidden, true)
  runtime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('WebRuntime：get_state 如实说明能力（没有 Live2D / 镜子）', async () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const state = valueOf(await runtime.call('get_state', {}))
  assert.equal(state.mode, 'web')
  assert.equal(state.capabilities.live2d, false)
  assert.equal(state.capabilities.mirror, false)
  const mirror = await runtime.call('look_in_mirror', {})
  assert.equal(mirror.isError, true)
  assert.match(mirror.content[0].text, /原生模式/)
  runtime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('WebRuntime：记忆能存、能查、能删，且落盘', async () => {
  const env = makeEnv()
  const first = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const saved = valueOf(await first.call('remember', { content: '老大喜欢喝美式', category: '偏好', slot: '偏好·咖啡' }))
  assert.ok(saved.id)
  const recalled = valueOf(await first.call('recall', { query: '美式' }))
  assert.equal(recalled.items.length, 1)
  assert.equal(recalled.items[0].content, '老大喜欢喝美式')
  first.dispose()

  // 新实例（模拟重启）应该读得到
  const second = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const again = valueOf(await second.call('recall', {}))
  assert.equal(again.items.length, 1)
  const forgot = valueOf(await second.call('forget', { id: saved.id }))
  assert.equal(forgot.forgotten, true)
  const after = valueOf(await second.call('recall', {}))
  assert.equal(after.items.length, 0)
  second.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('WebRuntime：同 slot 只留最新', async () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  await runtime.call('remember', { content: '喜欢美式', slot: '偏好·咖啡' })
  await runtime.call('remember', { content: '喜欢拿铁', slot: '偏好·咖啡' })
  const items = valueOf(await runtime.call('recall', {})).items
  assert.equal(items.length, 1)
  assert.equal(items[0].content, '喜欢拿铁')
  runtime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('WebRuntime：dress 接受完整 wearing 状态并发出视觉更新', async () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  let visualEvent = null
  runtime.on('resize', (event) => { visualEvent = event })

  await runtime.call('dress', { wear: ['长裙', '黑框眼镜'] })
  const replaced = valueOf(await runtime.call('dress', { wearing: ['脱鞋'] }))
  assert.deepEqual(replaced.wearing, ['脱鞋'])
  assert.deepEqual(runtime.state().wearing, ['脱鞋'])
  assert.deepEqual(visualEvent.wearing, ['脱鞋'])
  assert.equal(visualEvent.shape, runtime.state().shape)

  runtime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('WebRuntime：dress 与 update_settings 会校验并落盘', async () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  await runtime.call('dress', { wear: ['黑框眼镜', '长裙'] })
  assert.deepEqual(valueOf(await runtime.call('get_state', {})).wearing.sort(), ['长裙', '黑框眼镜'].sort())
  const changed = valueOf(await runtime.call('update_settings', { scale: 99, shape: 'full', 不存在: 1 }))
  assert.equal(changed.settings.scale, 1.5, '越界的 scale 应被忽略')
  assert.equal(changed.settings.shape, 'full')
  assert.equal(changed.settings.不存在, undefined, '未知字段要丢掉')
  runtime.dispose()

  const again = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  assert.equal(again.settings.shape, 'full')
  again.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('WebRuntime：focus 番茄钟状态', async () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const started = valueOf(await runtime.call('focus', { action: 'start' }))
  assert.equal(started.phase, 'work')
  assert.equal(valueOf(await runtime.call('get_state', {})).focus.phase, 'work')
  await runtime.call('focus', { action: 'stop' })
  assert.equal(valueOf(await runtime.call('get_state', {})).focus.phase, 'none')
  runtime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('WebRuntime：交互会记进 recent_events 并涨羁绊', async () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  runtime.noteInput({ action: 'stroke', zone: 'head', progress: 1 })
  runtime.noteInput({ action: 'tap', zone: 'face' })
  const events = valueOf(await runtime.call('recent_events', { after: 0 })).events
  assert.equal(events.length, 2)
  assert.equal(events[0].kind, 'stroke')
  const state = valueOf(await runtime.call('get_state', {}))
  assert.ok(state.affection.score >= 2)
  assert.ok(state.recent.length >= 2)
  runtime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('WebRuntime：Agent 事件变成台词和心情', async () => {
  const env = makeEnv()
  const runtime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const bubbles = []
  const moods = []
  runtime.on('bubble', (event) => bubbles.push(event.text))
  runtime.on('mood', (event) => moods.push(event.mood))
  const result = runtime.event('步骤开始', { total: '3', step: '编译' })
  assert.equal(bubbles.length, 1)
  assert.match(bubbles[0], /3 步/)
  assert.match(bubbles[0], /编译/)
  assert.ok(moods.includes('think'))
  assert.equal(JSON.parse(result.content[0].text).ok, true)
  runtime.event('没有这个事件')
  assert.equal(bubbles.length, 1, '没台词的事件不该硬编一句')
  runtime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('门面：web 模式走内置运行时，native 模式走 HTTP 后端', async () => {
  const env = makeEnv()
  const webRuntime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const calls = []
  const backend = {
    ready: true,
    call: async (name, args) => {
      calls.push(['native', name, args])
      return { content: [{ type: 'text', text: 'native' }] }
    },
    sendEvent: async (name) => {
      calls.push(['native-event', name])
      return { content: [] }
    },
    tools: async () => [{ name: 'say' }],
    state: async () => ({ mode: 'full' }),
    stats: () => ({ ready: true }),
  }
  let mode = 'web'
  const facade = new RuntimeFacade({ log: silentLog, backend, webRuntime, getMode: () => mode })

  assert.equal(facade.isWeb, true)
  assert.equal(facade.ready, true)
  const webResult = await facade.call('say', { text: 'hi' })
  assert.equal(webResult.content[0].type, 'text')
  assert.equal(calls.length, 0, 'web 模式不该碰 HTTP')

  mode = 'full'
  assert.equal(facade.isWeb, false)
  const nativeResult = await facade.call('say', { text: 'hi' })
  assert.equal(nativeResult.content[0].text, 'native')
  assert.deepEqual(calls[0], ['native', 'say', { text: 'hi' }])
  await facade.sendEvent('完成')
  assert.deepEqual(calls[1], ['native-event', '完成'])
  assert.equal((await facade.tools()).length, 1)

  facade.dispose?.()
  webRuntime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})

test('门面：web 模式下后端不可用也照常工作（这就是不依赖 exe 的意义）', async () => {
  const env = makeEnv()
  const webRuntime = new WebRuntime({ dirs: env.dirs, log: silentLog }).load()
  const facade = new RuntimeFacade({
    log: silentLog,
    backend: { ready: false, call: async () => { throw new Error('不该调用') } },
    webRuntime,
    getMode: () => 'web',
  })
  assert.equal(facade.ready, true)
  const result = await facade.call('get_state', {})
  assert.equal(JSON.parse(result.content[0].text).mode, 'web')
  webRuntime.dispose()
  rmSync(env.base, { recursive: true, force: true })
})
