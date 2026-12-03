/**
 * 事件桥测试：DSH 事件 → 桌宠事件。
 *
 * 最重要的一条：**waterfall 事件必须调用 next()**。`tools/pre-execute` 少了
 * next() 会让工具永远不执行；`approval/request` 少了 next() 会让授权弹窗卡死。
 * 这里直接把这两个当回归测试守着。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventBridge, cleanName, commandOf, isSubagent, outcomeOf, planNews, wasInterrupted } from '../src/event-bridge.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 假 Cordis 上下文：记下订阅，能手动触发。 */
function fakeCtx({ agents } = {}) {
  const handlers = new Map()
  return {
    handlers,
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    get(name) {
      if (name === 'agents') return { get: (id) => agents?.[id] }
      return undefined
    },
  }
}

/** 造一个 agent（带 session.header，用来判子代理）。 */
function fakeAgent(id, header = {}) {
  return { id, session: { header: { id }, ...{ header } }, ctx: {} }
}

test('isSubagent：看 session.header.origin / delegationDepth', () => {
  assert.equal(isSubagent({ session: { header: {} } }), false)
  assert.equal(isSubagent({ session: { header: { origin: 'subagent' } } }), true)
  assert.equal(isSubagent({ session: { header: { delegationDepth: 1 } } }), true)
  assert.equal(isSubagent({ session: { header: { delegationDepth: 0 } } }), false)
  assert.equal(isSubagent(undefined), false)
})

test('wasInterrupted：认多种中断痕迹', () => {
  assert.equal(wasInterrupted({ aborted: true }), true)
  assert.equal(wasInterrupted({ signal: { aborted: true } }), true)
  assert.equal(wasInterrupted({ error: { name: 'AbortError' } }), true)
  assert.equal(wasInterrupted({ reason: '用户中断' }), true)
  assert.equal(wasInterrupted({}), false)
  assert.equal(wasInterrupted(undefined), false)
})

test('outcomeOf：从文本里认出退出码', () => {
  const summary = outcomeOf({ content: [{ type: 'text', text: 'ok\n[exit code: 1]' }] })
  assert.equal(summary.exitCode, 1)
  assert.equal(summary.isError, false)
  const direct = outcomeOf({ content: [], value: { exitCode: 0 } })
  assert.equal(direct.exitCode, 0)
})

test('commandOf：只认 arguments.command', () => {
  assert.equal(commandOf({ arguments: { command: 'dotnet build' } }), 'dotnet build')
  assert.equal(commandOf({ arguments: {} }), '')
  assert.equal(commandOf({}), '')
})

test('cleanName：截短并去掉括号补充', () => {
  assert.equal(cleanName('编译渲染器（Release）'), '编译渲染器')
  assert.ok(cleanName('这是一个特别特别特别特别长的步骤名字').length <= 16)
})

test('planNews：清单变化的四种播报', () => {
  const plan1 = [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }]
  const start = planNews(null, plan1)
  assert.equal(start[0], '步骤开始')
  assert.equal(start[1].total, '2')
  const done = planNews(plan1, [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }])
  assert.equal(done[0], '步骤完成')
  assert.equal(done[1].next, 'b')
  const all = planNews(
    [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }],
    [{ content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }],
  )
  assert.equal(all[0], '步骤全完')
  assert.equal(planNews([{ content: 'a', status: 'completed' }], [{ content: 'a', status: 'completed' }]), null, '单步清单不报')
})

test('tools/pre-execute 一定调用 next()，且识别编译/测试', async () => {
  const events = []
  const bridge = new EventBridge({
    ctx: fakeCtx(),
    log: silentLog,
    sendEvent: async (name, vars) => events.push([name, vars]),
    getConfig: () => ({}),
  })
  bridge.start()
  const handler = bridge.ctx.handlers.get('tools/pre-execute')
  let called = 0
  const decision = await handler(
    { name: 'pwsh', callId: 'c1', arguments: { command: 'dotnet build -c Release' }, agent: fakeAgent('a1') },
    async () => {
      called += 1
      return { action: 'allow' }
    },
  )
  assert.equal(called, 1, 'next() 必须被调用')
  assert.deepEqual(decision, { action: 'allow' })
  assert.ok(events.some(([name]) => name === '编译中'))
  bridge.dispose()
})

test('approval/request 与 user-questions/request 也一定调用 next()', async () => {
  const bridge = new EventBridge({ ctx: fakeCtx(), log: silentLog, sendEvent: async () => {}, getConfig: () => ({}) })
  bridge.start()
  for (const type of ['approval/request', 'user-questions/request']) {
    const handler = bridge.ctx.handlers.get(type)
    let called = 0
    const result = await handler({}, async () => {
      called += 1
      return 'outcome'
    })
    assert.equal(called, 1, `${type} 必须调用 next()`)
    assert.equal(result, 'outcome')
  }
  bridge.dispose()
})

test('tools/result 里测试失败 → 编译失败，测试成功 → 测试通过', async () => {
  const events = []
  const bridge = new EventBridge({ ctx: fakeCtx(), log: silentLog, sendEvent: async (name) => events.push(name), getConfig: () => ({}) })
  bridge.start()
  const result = bridge.ctx.handlers.get('tools/result')
  result(
    { name: 'pwsh', callId: 'c9', arguments: { command: 'npm test' }, agent: fakeAgent('a1') },
    { content: [{ type: 'text', text: '2 failed' }], isError: false },
  )
  assert.deepEqual(events, ['编译失败'])
  result(
    { name: 'pwsh', callId: 'c10', arguments: { command: 'npm test' }, agent: fakeAgent('a1') },
    { content: [{ type: 'text', text: 'all good' }], isError: false },
  )
  assert.deepEqual(events, ['编译失败', '测试通过'])
  bridge.dispose()
})

test('命令失败 → 出错；成功且不是测试/编译 → 不播报', async () => {
  const events = []
  const bridge = new EventBridge({ ctx: fakeCtx(), log: silentLog, sendEvent: async (name) => events.push(name), getConfig: () => ({}) })
  bridge.start()
  const result = bridge.ctx.handlers.get('tools/result')
  result({ name: 'pwsh', callId: 'x1', arguments: { command: 'git status' }, agent: fakeAgent('a1') }, { content: [{ type: 'text', text: '[exit code: 2]' }] })
  assert.deepEqual(events, ['出错'])
  result({ name: 'pwsh', callId: 'x2', arguments: { command: 'git status' }, agent: fakeAgent('a1') }, { content: [{ type: 'text', text: 'fine' }] })
  assert.deepEqual(events, ['出错'])
  bridge.dispose()
})

test('子代理的工具结果不播报', async () => {
  const events = []
  const bridge = new EventBridge({ ctx: fakeCtx(), log: silentLog, sendEvent: async (name) => events.push(name), getConfig: () => ({}) })
  bridge.start()
  bridge.ctx.handlers.get('tools/result')(
    { name: 'pwsh', callId: 's1', arguments: { command: 'dotnet build' }, agent: fakeAgent('sub', { origin: 'subagent' }) },
    { content: [{ type: 'text', text: 'fail' }], isError: true },
  )
  assert.deepEqual(events, [])
  bridge.dispose()
})

test('agent/created 只对根 agent 喊一次开工', async () => {
  const events = []
  const bridge = new EventBridge({ ctx: fakeCtx(), log: silentLog, sendEvent: async (name) => events.push(name), getConfig: () => ({}) })
  bridge.start()
  const created = bridge.ctx.handlers.get('agent/created')
  created({ agent: fakeAgent('a1'), source: 'fresh' })
  created({ agent: fakeAgent('a1'), source: 'fresh' })
  created({ agent: fakeAgent('sub', { origin: 'subagent' }), source: 'fresh' })
  assert.deepEqual(events, ['开工'])
  bridge.dispose()
})

test('subagent/end 只在根上传一次子任务完成', async () => {
  const events = []
  const bridge = new EventBridge({ ctx: fakeCtx(), log: silentLog, sendEvent: async (name) => events.push(name), getConfig: () => ({}) })
  bridge.start()
  bridge.ctx.handlers.get('subagent/end')({ parent: fakeAgent('root') })
  bridge.ctx.handlers.get('subagent/end')({ parent: fakeAgent('sub', { origin: 'subagent' }) })
  assert.deepEqual(events, ['子任务完成'])
  bridge.dispose()
})

test('session/event：任务清单、压缩、授权结果', async () => {
  const events = []
  const agents = { s1: fakeAgent('s1') }
  const bridge = new EventBridge({
    ctx: fakeCtx({ agents }),
    log: silentLog,
    sendEvent: async (name, vars) => events.push([name, vars]),
    getConfig: () => ({}),
  })
  bridge.start()
  const sessionEvent = bridge.ctx.handlers.get('session/event')
  sessionEvent({ id: 's1' }, {
    type: 'todo/write',
    data: { todos: [{ content: '第一步', status: 'in_progress' }, { content: '第二步', status: 'pending' }] },
  })
  assert.ok(events.some(([name]) => name === '步骤开始'))
  sessionEvent({ id: 's1' }, { type: 'compaction/start', data: {} })
  sessionEvent({ id: 's1' }, { type: 'compaction/end', data: {} })
  sessionEvent({ id: 's1' }, { type: 'compaction/end', data: { error: 'boom' } })
  const names = events.map(([name]) => name)
  assert.ok(names.includes('压缩开始'))
  assert.equal(names.filter((name) => name === '压缩完成').length, 1, '压缩失败不播报完成')
  bridge.dispose()
})

test('事件发不出去也不会抛（故障不影响 Agent）', async () => {
  const bridge = new EventBridge({
    ctx: fakeCtx(),
    log: silentLog,
    sendEvent: () => {
      throw new Error('桌宠没开')
    },
    getConfig: () => ({}),
  })
  bridge.start()
  assert.doesNotThrow(() => bridge.ctx.handlers.get('agent/created')({ agent: fakeAgent('a1') }))
  bridge.dispose()
})

test('dispose 清订阅、清定时器', () => {
  const ctx = fakeCtx()
  const bridge = new EventBridge({ ctx, log: silentLog, sendEvent: async () => {}, getConfig: () => ({}) })
  bridge.start()
  assert.ok(ctx.handlers.size > 5)
  // 造一个挂起的思考计时器
  bridge.ctx.handlers.get('agent/inbox/inserted')({ agent: fakeAgent('a1') })
  assert.ok(bridge.stats().agents >= 0)
  bridge.dispose()
  assert.equal(ctx.handlers.size, 0)
  assert.equal(bridge.stats().subscriptions, 0)
})

test('stats 记下播报次数', async () => {
  const bridge = new EventBridge({ ctx: fakeCtx(), log: silentLog, sendEvent: async () => {}, getConfig: () => ({}) })
  bridge.start()
  bridge.ctx.handlers.get('agent/created')({ agent: fakeAgent('a1') })
  assert.equal(bridge.stats().counts['开工'], 1)
  bridge.dispose()
})
