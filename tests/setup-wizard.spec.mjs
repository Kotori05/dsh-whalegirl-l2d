import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { Config, DEFAULTS, snapshot } from '../config.js'
import { describeMissing, inspectSetup, runWizard } from '../src/setup-wizard.js'

function makeDeps(t, displayMode = 'auto') {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-wizard-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return {
    config: { ...DEFAULTS, displayMode },
    dirs: { data: join(base, 'data'), electron: join(base, 'electron'), deepfish: join(base, 'deepfish') },
    pluginRoot: join(base, 'plugin'),
    env: {},
  }
}

function makeElectron(dir, exeName = 'electron.exe') {
  mkdirSync(join(dir, 'resources'), { recursive: true })
  for (const file of [exeName, 'resources.pak', 'icudtl.dat']) writeFileSync(join(dir, file), '')
}

test('旧运行时配置只保留仍使用的显示、模型和迁移设置', () => {
  const oldConfig = {
    displayMode: 'browser',
    runtimeMode: 'native',
    preferLive2D: true,
    runtimeDir: 'old-runtime',
    legacyDir: 'old-install',
    modelPath: 'fish.model3.json',
    fps: 30,
  }
  const config = snapshot(Config ? Config(oldConfig) : oldConfig)
  assert.equal(config.displayMode, 'browser')
  assert.equal(config.runtimeDir, 'old-runtime')
  assert.equal(config.legacyDir, 'old-install')
  assert.equal(config.modelPath, 'fish.model3.json')
  assert.equal(config.allowCustomModels, true)
  assert.equal(snapshot({ allowCustomModels: false }).allowCustomModels, false)
  assert.equal(config.fps, 30)
  assert.equal(Object.hasOwn(config, 'runtimeMode'), false)
  assert.equal(Object.hasOwn(config, 'preferLive2D'), false)
})

test('旧配置中的原生模式不会引入编译或运行时依赖', async (t) => {
  const deps = makeDeps(t)
  deps.config.runtimeMode = 'native'
  deps.config.preferLive2D = true
  const report = await inspectSetup(deps)
  assert.deepEqual(report.steps.map(({ id, status, optional }) => ({ id, status, optional })), [
    { id: 'electron', status: 'missing', optional: true },
  ])
  assert.equal(report.ready, true)
  assert.equal(report.nextMissing, null)
  assert.deepEqual(report.optionalMissing, ['electron'])
  assert.deepEqual(describeMissing(report).missing, [])
})

test('独立窗口配置需要 Electron，并识别缓存版本与 DSH 自带的版本', async (t) => {
  const deps = makeDeps(t, 'electron')
  const missing = await inspectSetup(deps)
  assert.equal(missing.ready, false)
  assert.equal(missing.nextMissing, 'electron')
  assert.deepEqual(describeMissing(missing).missing, ['Electron 运行时'])

  const dshExe = join(deps.dirs.electron, 'dsh', 'DSH.exe')
  makeElectron(dirname(dshExe), 'DSH.exe')
  const dsh = await inspectSetup({ ...deps, env: { DSH_DESKTOP_NODE_EXECUTABLE: dshExe } })
  assert.equal(dsh.ready, true)
  assert.equal(dsh.steps[0].status, 'ok')

  makeElectron(join(deps.dirs.electron, deps.config.electronVersion))
  const cached = await inspectSetup(deps)
  assert.equal(cached.ready, true)
  assert.equal(cached.steps[0].status, 'ok')
})

test('检查安装包中的 Mochi2D 组件文件，缺少时保留浏览器显示', async (t) => {
  const deps = makeDeps(t, 'browser')
  const bundle = join(deps.pluginRoot, 'ui', 'mochi-runtime.js')
  const missing = await inspectSetup(deps)
  assert.equal(missing.runtimeAvailable, false)
  assert.equal(missing.ready, true)

  mkdirSync(bundle, { recursive: true })
  assert.equal((await inspectSetup(deps)).runtimeAvailable, false)
  rmSync(bundle, { recursive: true })
  writeFileSync(bundle, 'export {}')
  assert.equal((await inspectSetup(deps)).runtimeAvailable, true)
})

test('浏览器显示的向导不会提示安装 Electron', async (t) => {
  const deps = makeDeps(t, 'browser')
  const result = await runWizard({
    deps,
    io: { ask: () => assert.fail('unexpected prompt'), say() {} },
    provisionElectron: () => assert.fail('unexpected install'),
  })
  assert.deepEqual(result, { done: [], skipped: [], quit: false })
})

test('交互：下载成功后检查 Electron 是否可用', async (t) => {
  const deps = makeDeps(t, 'electron')
  const result = await runWizard({
    deps,
    io: { ask: async () => 'b', say() {} },
    provisionElectron: async ({ config, dirs }) => {
      assert.equal(config.autoInstallElectron, true)
      makeElectron(join(dirs.electron, config.electronVersion))
      return { ok: true }
    },
  })
  assert.deepEqual(result, { done: ['electron'], skipped: [], quit: false })
})

test('自动安装失败时结束向导，避免重复尝试下载', async (t) => {
  const deps = makeDeps(t)
  let attempts = 0
  const result = await runWizard({
    deps,
    autoYes: true,
    io: { ask: () => assert.fail('unexpected prompt'), say() {} },
    provisionElectron: async () => { attempts += 1; return { ok: false } },
  })
  assert.equal(attempts, 1)
  assert.equal(result.failed, true)
})

test('交互：保存跳过 Electron 的选择，并保留旧记录', async (t) => {
  const deps = makeDeps(t)
  mkdirSync(deps.dirs.data, { recursive: true })
  const skipFile = join(deps.dirs.data, 'setup-skips.json')
  writeFileSync(skipFile, '["sdk", "build"]')

  const result = await runWizard({ deps, io: { ask: async () => 's', say() {} } })
  assert.deepEqual(result.skipped, ['electron'])
  assert.deepEqual((await inspectSetup(deps)).skipped, ['electron'])
  assert.deepEqual(JSON.parse(readFileSync(skipFile, 'utf8')), ['sdk', 'build', 'electron'])
})
