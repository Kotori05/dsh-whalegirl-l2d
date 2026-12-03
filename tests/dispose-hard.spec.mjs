/** dispose({hard})：禁用插件时必须把 Electron/运行时真的杀掉（验收 #5）。 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RuntimeSupervisor } from '../src/runtime-supervisor.js'

class FakeChild extends EventEmitter {
  constructor(pid = 9100) {
    super()
    this.pid = pid
    this.exitCode = null
    this.signalCode = null
    this.killed = false
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.stdin = { write() {}, end() {}, destroyed: false, on() {} }
  }

  kill() {
    this.killed = true
    this.exitCode = 0
    queueMicrotask(() => this.emit('exit', 0, null))
    return true
  }
}

function make() {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-dispose-'))
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({ fps: 30, scale: 1, shape: 'small' }),
    dirs: { data: base, deepfish: join(base, 'rt'), control: join(base, 'c.json'), lease: join(base, 'l.json') },
    pluginRoot: process.cwd(),
    pluginDesktopDir: process.cwd(),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    frameHub: { stats: () => ({}), publish() {}, subscribe: () => ({ unsubscribe() {} }) },
    server: null,
    backend: {},
  })
  return { base, supervisor }
}

const within = (promise, ms = 12000) => Promise.race([
  promise,
  new Promise((resolve) => setTimeout(() => resolve('timeout'), ms)),
])

test('默认 dispose 不杀 Electron（留待热重载接管）', async () => {
  const { base, supervisor } = make()
  const child = new FakeChild()
  supervisor.electron = child
  await within(supervisor.dispose())
  assert.equal(child.killed, false)
  rmSync(base, { recursive: true, force: true })
})

test('dispose({hard:true}) 会杀掉 Electron 和运行时', async () => {
  const { base, supervisor } = make()
  const child = new FakeChild(9200)
  const runtime = new FakeChild(9201)
  supervisor.electron = child
  supervisor.runtimeProcess = runtime
  await within(supervisor.dispose({ hard: true }))
  assert.equal(child.killed, true, 'Electron 必须退出')
  assert.equal(runtime.killed, true, '后台运行时必须退出')
  assert.equal(supervisor.electron, null)
  assert.equal(supervisor.runtimeProcess, null)
  rmSync(base, { recursive: true, force: true })
})
