/** 插件热重载保留 Electron，硬停等待 Electron 正常关闭。 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RuntimeSupervisor } from '../src/runtime-supervisor.js'

function make(t) {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-dispose-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
  const shutdowns = []
  const supervisor = new RuntimeSupervisor({
    getConfig: () => ({ fps: 30, scale: 1, shape: 'small' }),
    dirs: { data: base, lease: join(base, 'l.json') },
    pluginRoot: process.cwd(),
    pluginDesktopDir: process.cwd(),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    server: {
      requestShutdown(reason) {
        shutdowns.push(reason)
        queueMicrotask(() => {
          child.exitCode = 0
          child.emit('exit', 0, null)
        })
      },
    },
  })
  supervisor.electron = child
  return { supervisor, child, shutdowns }
}

test('默认 dispose 保留 Electron，留待热重载接管', async (t) => {
  const { supervisor, child, shutdowns } = make(t)
  await supervisor.dispose()
  assert.equal(supervisor.electron, child)
  assert.equal(child.exitCode, null)
  assert.deepEqual(shutdowns, [])
})

test('dispose({hard:true}) 请求 Electron 退出并等待完成', async (t) => {
  const { supervisor, child, shutdowns } = make(t)
  await supervisor.dispose({ hard: true })
  assert.equal(shutdowns.length, 1)
  assert.equal(child.exitCode, 0)
  assert.equal(supervisor.electron, null)
})
