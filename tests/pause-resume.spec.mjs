/** 暂停/恢复：只停子进程，保留插件注册状态。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RuntimeSupervisor } from '../src/runtime-supervisor.js'

/** 造一个只测包装逻辑的 supervisor（stop/start 都被替换）。 */
function makeSupervisor() {
  const calls = { stop: 0, start: 0 }
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({ fps: 30, scale: 1, shape: 'small' }),
    dirs: { data: process.cwd(), lease: `${process.cwd()}/deepfish-test-lease.json` },
    pluginRoot: process.cwd(),
    pluginDesktopDir: process.cwd(),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    frameHub: { stats: () => ({}), publish() {}, subscribe: () => ({ unsubscribe() {} }) },
    server: null,
    backend: {},
    createRenderer: () => ({ on() {}, sendAll: () => 0, send: () => true, stop() {}, resize() {}, stats: () => ({}) }),
  })
  supervisor.stop = async () => { calls.stop += 1 }
  supervisor.start = async () => { calls.start += 1; return { ok: true } }
  return { supervisor, calls }
}

test('pause 会停运行时并标记 paused', async () => {
  const { supervisor, calls } = makeSupervisor()
  const result = await supervisor.pause('test')
  assert.equal(result.ok, true)
  assert.equal(result.paused, true)
  assert.equal(calls.stop, 1)
  assert.equal(supervisor.paused, true)
  assert.equal(supervisor.state.paused, true, '诊断状态里也要能看出暂停')
})

test('resume 会重新启动并清掉 paused', async () => {
  const { supervisor, calls } = makeSupervisor()
  await supervisor.pause('test')
  await supervisor.resume()
  assert.equal(calls.start, 1)
  assert.equal(supervisor.paused, false)
})

test('停止失败时如实返回 ok:false，不吞掉状态', async () => {
  const { supervisor } = makeSupervisor()
  supervisor.stop = async () => { throw new Error('boom') }
  const result = await supervisor.pause('test')
  assert.equal(result.ok, false)
  assert.equal(supervisor.paused, true, '失败也要保持暂停意图，避免自动恢复')
})
