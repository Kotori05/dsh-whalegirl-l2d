/**
 * Electron 运行时解析/供给测试。
 *
 * 不联网：下载成功路径由真实烟测覆盖（见 README「验证」一节），这里只验证
 * 「判断一个目录是不是可用的 Electron」这一层——它决定了会不会重复下载、
 * 会不会把 DSH 的 node.exe 误当成 Electron。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  assetName, buildUrls, ensureElectron, expectedChecksum, explicitCandidates,
  inspectRuntime, prepareLauncher, pruneOld,
} from '../src/electron-provisioner.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 造一个「像 Electron」的目录。 */
function makeRuntime(dir, { packaged = false } = {}) {
  mkdirSync(join(dir, 'resources'), { recursive: true })
  mkdirSync(join(dir, 'locales'), { recursive: true })
  writeFileSync(join(dir, 'DSH.exe'), 'MZ fake')
  writeFileSync(join(dir, 'resources.pak'), 'pak')
  writeFileSync(join(dir, 'icudtl.dat'), 'icu')
  writeFileSync(join(dir, 'version'), '"39.8.10"')
  writeFileSync(join(dir, 'locales', 'en-US.pak'), 'x')
  if (packaged) writeFileSync(join(dir, 'resources', 'app.asar'), 'asar')
  else writeFileSync(join(dir, 'resources', 'default_app.asar'), 'default')
  return dir
}

function tempDir(name) {
  return mkdtempSync(join(tmpdir(), `deepfish-${name}-`))
}

test('普通 electron.exe 目录识别成 vanilla', () => {
  const dir = makeRuntime(tempDir('vanilla'))
  const info = inspectRuntime(dir)
  assert.equal(info.ok, true)
  assert.equal(info.kind, 'vanilla')
  assert.equal(info.version, '39.8.10')
  assert.match(info.exe, /DSH\.exe$/)
  rmSync(dir, { recursive: true, force: true })
})

test('带 resources/app.asar 的识别成 packaged（DSH Desktop 的形态）', () => {
  const dir = makeRuntime(tempDir('packaged'), { packaged: true })
  assert.equal(inspectRuntime(dir).kind, 'packaged')
  rmSync(dir, { recursive: true, force: true })
})

test('缺 resources.pak / icudtl.dat 的目录不算可用运行时', () => {
  const dir = tempDir('broken')
  writeFileSync(join(dir, 'DSH.exe'), 'MZ')
  mkdirSync(join(dir, 'resources'))
  const info = inspectRuntime(dir)
  assert.equal(info.ok, false)
  assert.ok(info.problems.some((problem) => problem.includes('resources.pak')))
  rmSync(dir, { recursive: true, force: true })
})

test('空目录/不存在的目录给出明确原因', () => {
  assert.equal(inspectRuntime('').ok, false)
  assert.match(inspectRuntime(join(tmpdir(), 'nope-xyz')).problems[0], /不存在/)
})

test('exeName 能指定要用哪个 exe（DSH_DESKTOP_NODE_EXECUTABLE 的场景）', () => {
  const dir = makeRuntime(tempDir('named'))
  writeFileSync(join(dir, 'electron.exe'), 'MZ')
  const info = inspectRuntime(dir, { exeName: 'electron.exe' })
  assert.match(info.exe, /electron\.exe$/)
  rmSync(dir, { recursive: true, force: true })
})

test('explicitCandidates 只认环境变量里真实存在的路径', () => {
  const dir = makeRuntime(tempDir('env'))
  const exe = join(dir, 'DSH.exe')
  const candidates = explicitCandidates({ DSH_DESKTOP_NODE_EXECUTABLE: exe })
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].source, 'DSH_DESKTOP_NODE_EXECUTABLE')
  assert.equal(candidates[0].exeName, 'DSH.exe')
  assert.equal(explicitCandidates({ DSH_DESKTOP_NODE_EXECUTABLE: join(dir, 'nope.exe') }).length, 0)
  rmSync(dir, { recursive: true, force: true })
})

test('普通 node.exe 不会被当成 Electron', async () => {
  const dir = tempDir('node')
  writeFileSync(join(dir, 'node.exe'), 'MZ')
  const result = await ensureElectron({
    config: { electronVersion: '39.8.10', autoInstallElectron: false },
    dirs: { electron: join(dir, 'electron') },
    pluginRoot: dir,
    log: silentLog,
    env: { DSH_NODE_EXECUTABLE: join(dir, 'node.exe') },
    downloadEnabled: false,
  })
  assert.equal(result.ok, false, 'node.exe 不是 Electron，不能复用')
  rmSync(dir, { recursive: true, force: true })
})

test('已安装的插件专属运行时会直接复用，不重新下载', async () => {
  const dir = tempDir('cached')
  const electronRoot = join(dir, 'electron')
  const installed = makeRuntime(join(electronRoot, '39.8.10'))
  const result = await ensureElectron({
    config: { electronVersion: '39.8.10', autoInstallElectron: true },
    dirs: { electron: electronRoot },
    pluginRoot: dir,
    log: silentLog,
    env: {},
    downloadEnabled: false,
  })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'installed')
  assert.equal(result.dir, installed)
  rmSync(dir, { recursive: true, force: true })
})

test('下载地址：配置镜像优先，其余按内置顺序', () => {
  const urls = buildUrls({ version: '39.8.10', file: assetName('39.8.10'), mirror: 'https://npmmirror.com/mirrors/electron/' })
  assert.equal(urls[0], 'https://npmmirror.com/mirrors/electron/39.8.10/electron-v39.8.10-win32-x64.zip')
  assert.ok(urls.some((url) => url.includes('github.com/electron/electron/releases/download')))
  const template = buildUrls({ version: '1.2.3', file: 'x.zip', mirror: 'https://m.example/{version}/' })
  assert.equal(template[0], 'https://m.example/1.2.3/x.zip')
})

test('内置版本有固定 SHA-256，不走网络', async () => {
  const digest = await expectedChecksum({ version: '39.8.10', file: assetName('39.8.10'), config: {}, log: silentLog })
  assert.equal(digest, '4478410a35a8399b7745085096695a37877f176755182a71e27eddc245cd98d5')
})

test('拿不到校验和时返回 null（下载会标记为未校验）', async () => {
  const digest = await expectedChecksum({
    version: '0.0.1',
    file: 'x.zip',
    config: {},
    log: silentLog,
    fetchImpl: async () => ({ ok: false, status: 404 }),
  })
  assert.equal(digest, null)
})

test('packaged 运行时会被供给成启动器目录（有自己的 resources/app）', () => {
  const dir = tempDir('launcher')
  const runtime = makeRuntime(join(dir, 'runtime'), { packaged: true })
  const result = prepareLauncher({
    runtimeDir: runtime,
    electronRoot: join(dir, 'electron'),
    pluginDesktopDir: join(dir, 'desktop'),
    log: silentLog,
  })
  assert.equal(result.ok, true)
  assert.ok(existsSync(join(result.dir, 'DSH.exe')))
  const appPackage = JSON.parse(readFileSync(join(result.dir, 'resources', 'app', 'package.json'), 'utf8'))
  assert.equal(appPackage.main, 'bootstrap.cjs')
  const bootstrap = readFileSync(join(result.dir, 'resources', 'app', 'bootstrap.cjs'), 'utf8')
  assert.match(bootstrap, /DEEP_PET_MAIN/)
  assert.ok(existsSync(join(result.dir, 'resources.pak')), '运行时文件要带过去')
  assert.ok(!existsSync(join(result.dir, 'resources', 'app.asar')), '原来的 app.asar 不能带（会盖掉我们）')
  rmSync(dir, { recursive: true, force: true })
})

test('vanilla 运行时不需要启动器，直接用', () => {
  const dir = tempDir('novanilla')
  const runtime = makeRuntime(join(dir, 'runtime'))
  const result = prepareLauncher({
    runtimeDir: runtime,
    electronRoot: join(dir, 'electron'),
    pluginDesktopDir: join(dir, 'desktop'),
    log: silentLog,
  })
  assert.equal(result.ok, true)
  assert.equal(result.dir, runtime)
  rmSync(dir, { recursive: true, force: true })
})

test('pruneOld 只留最近的版本目录、清掉临时目录', () => {
  const dir = tempDir('prune')
  for (const name of ['1.0.0', '2.0.0', '3.0.0', '3.0.0.tmp-1-2']) mkdirSync(join(dir, name))
  pruneOld(dir, 2, silentLog)
  assert.ok(!existsSync(join(dir, '1.0.0')))
  assert.ok(!existsSync(join(dir, '3.0.0.tmp-1-2')))
  assert.ok(existsSync(join(dir, '3.0.0')))
  rmSync(dir, { recursive: true, force: true })
})
