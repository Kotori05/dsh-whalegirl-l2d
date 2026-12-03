import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { RuntimeSupervisor } from '../src/runtime-supervisor.js'

class FakeChild extends EventEmitter {
  constructor(pid = 4242) {
    super()
    this.pid = pid
    this.exitCode = null
    this.signalCode = null
    this.killCalls = []
  }

  exit(code = 0, signal = null) {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
  }

  kill(signal = 'SIGTERM') {
    this.killCalls.push(signal)
    queueMicrotask(() => this.exit(0, signal))
    return true
  }
}

function makeSupervisor({ child, runtime = false, requestShutdown } = {}) {
  const calls = { requestQuit: 0, requestShutdown: 0, events: [] }
  const server = {
    requestQuit() {
      calls.requestQuit += 1
      throw new Error('Host stop must not call the Electron → Host quit callback')
    },
    requestShutdown(reason) {
      calls.requestShutdown += 1
      calls.events.push({ type: 'host-shutdown', reason })
      requestShutdown?.(reason)
    },
  }
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({
      fps: 30,
      scale: 1,
      shape: 'small',
      startHidden: true,
      hostLeaseTimeoutMs: 10000,
      restartOnCrash: true,
    }),
    dirs: { data: process.cwd(), lease: `${process.cwd()}/deepfish-test-lease.json` },
    pluginRoot: process.cwd(),
    pluginDesktopDir: process.cwd(),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    frameHub: { stats: () => ({ frames: 0 }) },
    server,
    backend: {},
  })
  supervisor.phase = 'running'
  if (runtime) supervisor.runtimeProcess = child
  else supervisor.electron = child
  return { supervisor, calls, server }
}

test('only the current Electron process can complete the desktop handshake', () => {
  const child = new FakeChild()
  const { supervisor } = makeSupervisor({ child })
  assert.equal(supervisor.markElectronReady({ pid: child.pid - 1 }), false)
  assert.equal(supervisor.state.electron.ready, false)
  assert.equal(supervisor.markElectronReady({ pid: child.pid }), true)
  assert.equal(supervisor.state.electron.ready, true)
})

test('Host stop uses one-way shutdown event; it never calls requestQuit recursively', async () => {
  const child = new FakeChild()
  const { supervisor, calls } = makeSupervisor({
    child,
    requestShutdown: () => setTimeout(() => child.exit(0), 5),
  })

  await supervisor.stop({ reason: 'test-host-stop', electronTimeoutMs: 100 })

  assert.equal(calls.requestQuit, 0)
  assert.equal(calls.requestShutdown, 1)
  assert.equal(supervisor.phase, 'stopped')
  assert.equal(supervisor.electron, null)
  assert.equal(child.listenerCount('exit'), 0)
})

test('concurrent stop calls share one Promise and one shutdown request', async () => {
  const child = new FakeChild()
  const { supervisor, calls } = makeSupervisor({
    child,
    requestShutdown: () => setTimeout(() => child.exit(0), 5),
  })

  const first = supervisor.stop({ reason: 'first', electronTimeoutMs: 100 })
  const second = supervisor.stop({ reason: 'second', userQuit: true, electronTimeoutMs: 100 })

  assert.strictEqual(first, second)
  await Promise.all([first, second])

  assert.equal(calls.requestQuit, 0)
  assert.equal(calls.requestShutdown, 1)
  assert.equal(supervisor.userQuit, true)
  assert.equal(supervisor.phase, 'stopped')
})

test('Electron already quitting is awaited without sending a second shutdown event', async () => {
  const child = new FakeChild()
  const { supervisor, calls } = makeSupervisor({
    child,
    requestShutdown: () => setTimeout(() => child.exit(0), 5),
  })

  const stopping = supervisor.stop({
    reason: 'electron-user-exit',
    userQuit: true,
    electronAlreadyQuitting: true,
    electronTimeoutMs: 100,
  })
  setTimeout(() => child.exit(0), 5)
  await stopping

  assert.equal(calls.requestQuit, 0)
  assert.equal(calls.requestShutdown, 0)
  assert.equal(supervisor.phase, 'stopped')
})

test('runtime termination does not request Electron quit and removes process listener', async () => {
  const child = new FakeChild(5151)
  const { supervisor, calls } = makeSupervisor({ child, runtime: true })

  const keepAlive = setTimeout(() => {}, 50)
  await supervisor.stop({ reason: 'runtime-stop', runtimeTimeoutMs: 5 })
  clearTimeout(keepAlive)

  assert.equal(calls.requestQuit, 0)
  assert.equal(calls.requestShutdown, 0)
  assert.deepEqual(child.killCalls, ['SIGKILL'])
  assert.equal(child.listenerCount('exit'), 0)
  assert.equal(supervisor.runtimeProcess, null)
  assert.equal(supervisor.phase, 'stopped')
})
