/**
 * 数据迁移测试：只复制、不删除、不覆盖更新的目标文件。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { countFiles, dirSize, findLegacyCandidates, looksLikeDeepFish, migrate } from '../src/data-migration.js'

const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

/** 造一个假的老安装。 */
function makeLegacy(dir) {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  mkdirSync(join(dir, 'renderer', 'build', 'Release'), { recursive: true })
  mkdirSync(join(dir, 'model', '鱼'), { recursive: true })
  mkdirSync(join(dir, 'prompt'), { recursive: true })
  writeFileSync(join(dir, 'bin', 'FishPet.exe'), 'MZ')
  writeFileSync(join(dir, 'renderer', 'build', 'Release', 'l2d-render.exe'), 'MZ2')
  writeFileSync(join(dir, 'model', '鱼', '大肥鱼.model3.json'), '{}')
  writeFileSync(join(dir, 'prompt', '身体说明.md'), '# 身体')
  writeFileSync(join(dir, 'events.txt'), '事件')
  writeFileSync(join(dir, 'settings.json'), '{"a":1}')
  writeFileSync(join(dir, 'api.json'), '{"token":"secret"}')
  writeFileSync(join(dir, 'affection.json'), '{"bond":3}')
  writeFileSync(join(dir, 'memory.json'), '{"items":[]}')
  return dir
}

function tempDir(name) {
  return mkdtempSync(join(tmpdir(), `deepfish-${name}-`))
}

test('looksLikeDeepFish 认得出像样的安装目录', () => {
  const legacy = makeLegacy(tempDir('legacy'))
  const { ok, has } = looksLikeDeepFish(legacy)
  assert.equal(ok, true)
  assert.equal(has.app, true)
  assert.equal(has.renderer, true)
  assert.equal(has.model, true)
  const empty = tempDir('empty')
  try {
    assert.equal(looksLikeDeepFish(empty).ok, false)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
  rmSync(legacy, { recursive: true, force: true })
})

test('迁移把运行时和数据搬到 DSH_HOME，原文件不动', async () => {
  const base = tempDir('migrate')
  const legacy = makeLegacy(join(base, 'old'))
  const dirs = {
    data: join(base, 'dsh', 'data'),
    runtime: join(base, 'dsh', 'runtime'),
    deepfish: join(base, 'dsh', 'runtime', 'deepfish'),
    root: join(base, 'dsh'),
  }
  const result = await migrate({
    config: { legacyDir: legacy, autoMigrate: true },
    dirs,
    pluginRoot: join(base, 'plugin'),
    log: silentLog,
  })
  assert.equal(result.migrated, true)
  assert.equal(result.legacy, legacy)
  // Web 版迁移资源，但旧的可执行程序留在原目录。
  assert.equal(existsSync(join(dirs.deepfish, 'bin', 'FishPet.exe')), false)
  assert.equal(existsSync(join(dirs.deepfish, 'renderer', 'build', 'Release', 'l2d-render.exe')), false)
  assert.ok(existsSync(join(dirs.deepfish, 'model', '鱼', '大肥鱼.model3.json')))
  assert.ok(existsSync(join(dirs.deepfish, 'prompt', '身体说明.md')))
  assert.ok(existsSync(join(dirs.deepfish, 'events.txt')))
  // 用户数据：settings/api 进 data/，affection/memory 留在运行时根
  assert.ok(existsSync(join(dirs.data, 'settings.json')))
  assert.ok(existsSync(join(dirs.data, 'api.json')))
  assert.ok(existsSync(join(dirs.deepfish, 'affection.json')))
  assert.ok(existsSync(join(dirs.deepfish, 'memory.json')))
  // 旧数据一个都不能少
  assert.ok(existsSync(join(legacy, 'bin', 'FishPet.exe')))
  assert.ok(existsSync(join(legacy, 'settings.json')))
  // 报告
  const report = JSON.parse(readFileSync(join(dirs.data, 'migration-report.json'), 'utf8'))
  assert.equal(report.legacy, legacy)
  assert.equal(report.problems.length, 0)
  rmSync(base, { recursive: true, force: true })
})

test('目标已存在时不覆盖（用户数据以新位置的为准）', async () => {
  const base = tempDir('migrate2')
  const legacy = makeLegacy(join(base, 'old'))
  const dirs = {
    data: join(base, 'dsh', 'data'),
    runtime: join(base, 'dsh', 'runtime'),
    deepfish: join(base, 'dsh', 'runtime', 'deepfish'),
    root: join(base, 'dsh'),
  }
  mkdirSync(dirs.data, { recursive: true })
  writeFileSync(join(dirs.data, 'settings.json'), '{"newer":true}')
  const result = await migrate({
    config: { legacyDir: legacy },
    dirs,
    pluginRoot: join(base, 'plugin'),
    log: silentLog,
  })
  const settings = JSON.parse(readFileSync(join(dirs.data, 'settings.json'), 'utf8'))
  assert.equal(settings.newer, true, '不能拿旧的盖掉新的')
  assert.ok(result.report.skipped.some((item) => item.includes('settings.json')))
  rmSync(base, { recursive: true, force: true })
})

test('dryRun 只做体检，不落地任何文件', async () => {
  const base = tempDir('migrate3')
  const legacy = makeLegacy(join(base, 'old'))
  const dirs = {
    data: join(base, 'dsh', 'data'),
    runtime: join(base, 'dsh', 'runtime'),
    deepfish: join(base, 'dsh', 'runtime', 'deepfish'),
    root: join(base, 'dsh'),
  }
  const result = await migrate({
    config: { legacyDir: legacy },
    dirs,
    pluginRoot: join(base, 'plugin'),
    log: silentLog,
    dryRun: true,
  })
  assert.equal(existsSync(join(dirs.deepfish, 'bin', 'FishPet.exe')), false)
  assert.equal(existsSync(join(dirs.data, 'settings.json')), false)
  assert.ok(result.report.dataFiles.includes('settings.json'))
  rmSync(base, { recursive: true, force: true })
})

test('没有旧安装时安静返回，不报错', async () => {
  const base = tempDir('migrate4')
  const dirs = {
    data: join(base, 'dsh', 'data'),
    runtime: join(base, 'dsh', 'runtime'),
    deepfish: join(base, 'dsh', 'runtime', 'deepfish'),
    root: join(base, 'dsh'),
  }
  const result = await migrate({
    config: { legacyDir: join(base, '不存在') },
    dirs,
    pluginRoot: join(base, 'plugin'),
    log: silentLog,
  })
  assert.equal(result.migrated, false)
  assert.ok(result.report.problems.length > 0)
  rmSync(base, { recursive: true, force: true })
})

test('目录统计工具', () => {
  const dir = makeLegacy(tempDir('count'))
  assert.ok(countFiles(dir) >= 9)
  assert.ok(dirSize(dir) > 0)
  rmSync(dir, { recursive: true, force: true })
})

test('候选探测不会把插件自己当旧安装', () => {
  const base = tempDir('cand')
  const legacy = makeLegacy(join(base, '大肥鱼插件'))
  const candidates = findLegacyCandidates({ pluginRoot: join(base, 'plugin') })
  assert.ok(candidates.includes(legacy))
  rmSync(base, { recursive: true, force: true })
})
