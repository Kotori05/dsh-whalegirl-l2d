import test from 'node:test'
import assert from 'node:assert/strict'
import { ControlServer } from '../src/control-server.js'

test('requestQuit invokes only the Host user-quit callback', () => {
  let quitCalls = 0
  const events = []
  const server = new ControlServer({
    log: { info() {}, warn() {} },
    frameHub: { stats: () => ({}) },
    uiDir: process.cwd(),
    controlFile: `${process.cwd()}/control-test.json`,
    getConfig: () => ({}),
    onQuitRequest: (reason) => {
      quitCalls += 1
      assert.equal(reason, 'ui')
    },
    nonce: 'test',
  })
  server.pushUiEvent = (event) => events.push(event)

  server.requestQuit('ui')

  assert.equal(quitCalls, 1)
  assert.equal(events.length, 0)
})

test('requestShutdown only queues a Host-to-Electron UI event', () => {
  let quitCalls = 0
  const events = []
  const server = new ControlServer({
    log: { info() {}, warn() {} },
    frameHub: { stats: () => ({}) },
    uiDir: process.cwd(),
    controlFile: `${process.cwd()}/control-test.json`,
    getConfig: () => ({}),
    onQuitRequest: () => { quitCalls += 1 },
    nonce: 'test',
  })

  server.requestShutdown('plugin-unload')

  assert.equal(quitCalls, 0)
  assert.deepEqual(server.uiEvents.map(({ type, reason }) => ({ type, reason })), [
    { type: 'host-shutdown', reason: 'plugin-unload' },
  ])
})
