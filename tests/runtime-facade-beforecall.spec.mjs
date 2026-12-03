/** 工具调用前的按需启动钩子。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RuntimeFacade } from '../src/runtime-facade.js'

const webRuntime = {
  call: async (name) => ({ content: [{ type: 'text', text: name }] }),
  state: () => ({}),
  tools: () => [],
}

test('beforeCall 在工具执行前被调用（且拿到工具名）', async () => {
  const seen = []
  const facade = new RuntimeFacade({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    backend: null,
    webRuntime,
    getMode: () => 'web',
    beforeCall: (name) => { seen.push(name) },
  })
  await facade.call('say', { text: '你好' })
  assert.deepEqual(seen, ['say'])
})

test('beforeCall 抛错不阻断工具本身', async () => {
  const facade = new RuntimeFacade({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    backend: null,
    webRuntime,
    getMode: () => 'web',
    beforeCall: () => { throw new Error('拉起失败') },
  })
  const result = await facade.call('show', {})
  assert.equal(result.content[0].text, 'show')
})

test('没有 beforeCall 时照常工作', async () => {
  const facade = new RuntimeFacade({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    backend: null,
    webRuntime,
    getMode: () => 'web',
  })
  const result = await facade.call('get_state', {})
  assert.equal(result.content[0].text, 'get_state')
})
