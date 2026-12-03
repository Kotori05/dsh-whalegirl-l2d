/**
 * 首次设置向导测试。
 *
 * 这里不真的去装 .NET / VS / SDK —— 检查器可以注入，所以能确定地验证：
 *   · 每一步「缺什么」都说人话，并给出可执行的下一步；
 *   · 交互循环的每个按键（回车/q/s/o/f/c/b）都按预期走；
 *   · 自动动作只在真的能自动时才出现；
 *   · 跳过的步骤会被记住，下次不再问。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  STEP_ORDER, findFile, inspectSetup, loadSkips, addSkip, clearSkip, openTarget, printReport, runWizard,
} from '../src/setup-wizard.js'

/** 造一套临时 deps。 */
function makeDeps(overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-wizard-'))
  const dirs = {
    dshHome: base,
    root: join(base, 'deepfish'),
    data: join(base, 'deepfish', 'data'),
    runtime: join(base, 'deepfish', 'runtime'),
    logs: join(base, 'deepfish', 'logs'),
    electron: join(base, 'deepfish', 'runtime', 'electron'),
    deepfish: join(base, 'deepfish', 'runtime', 'deepfish'),
    control: join(base, 'deepfish', 'control.json'),
    lease: join(base, 'deepfish', 'lease.json'),
  }
  for (const dir of [dirs.data, dirs.deepfish]) mkdirSync(dir, { recursive: true })
  return {
    config: { electronVersion: '39.8.10', modelPath: '' },
    dirs,
    pluginRoot: join(base, 'plugin'),
    log: null,
    env: {},
    base,
    ...overrides,
  }
}

/** 收集输出的假 io。 */
function fakeIo(answers) {
  const lines = []
  const queue = [...answers]
  return {
    lines,
    say: (line) => lines.push(String(line)),
    ask: async () => {
      const next = queue.shift()
      if (next === undefined) throw new Error('没有更多答案了')
      return next
    },
    remaining: () => queue.length,
  }
}

test('findFile 会跳过 node_modules / .git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepfish-find-'))
  mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'x', 'target.h'), 'no')
  mkdirSync(join(dir, 'Core', 'include'), { recursive: true })
  writeFileSync(join(dir, 'Core', 'include', 'target.h'), 'yes')
  const hit = findFile(dir, 'target.h')
  assert.ok(hit && hit.endsWith(join('Core', 'include', 'target.h')))
  assert.equal(findFile(dir, 'nope.h'), null)
  rmSync(dir, { recursive: true, force: true })
})

test('空环境：9 项都说出缺什么，且给出下一步', async () => {
  const deps = makeDeps()
  const report = await inspectSetup(deps, async (id) => ({
    id,
    status: 'missing',
    detail: '测试用：缺',
    fix: { kind: id === 'electron' ? 'auto' : 'manual', action: 'electron', manual: '按说明放好' },
  }))
  assert.equal(report.steps.length, STEP_ORDER.length)
  // 默认（auto + web）没有任何「必需项」：不装 exe 也能用浏览器页面跑
  assert.equal(report.ready, true)
  assert.equal(report.nextMissing, null)
  // 明确要桌面窗口时，Electron 才变成必需
  const strict = await inspectSetup({ ...deps, config: { ...deps.config, displayMode: 'electron' } }, async (id) => ({
    id, status: 'missing', detail: '缺', fix: { kind: id === 'electron' ? 'auto' : 'manual' },
  }))
  assert.equal(strict.ready, false)
  assert.equal(strict.nextMissing, 'electron')
  rmSync(deps.base, { recursive: true, force: true })
})

test('真检查器在空目录上不抛错，且每一项都有 detail', async () => {
  const deps = makeDeps()
  const report = await inspectSetup(deps)
  assert.equal(report.steps.length, STEP_ORDER.length)
  for (const step of report.steps) {
    assert.equal(typeof step.detail, 'string')
    assert.ok(step.detail.length > 0, `${step.id} 没有 detail`)
    assert.ok(['ok', 'missing', 'unknown'].includes(step.status))
  }
  // 一个什么都没有的目录，至少 sources/sdk/model/patch 应该报缺
  const byId = Object.fromEntries(report.steps.map((step) => [step.id, step]))
  assert.equal(byId.sources.status, 'missing')
  assert.equal(byId.sdk.status, 'missing')
  assert.equal(byId.model.status, 'missing')
  rmSync(deps.base, { recursive: true, force: true })
})

test('SDK 完整才判 ok：只有头文件还不够', async () => {
  const deps = makeDeps()
  const sdk = join(deps.dirs.deepfish, 'sdk', 'CubismSdkForNative-5-r.5')
  // 先只放头文件：应该报缺（不能只看一个 h 就放行）
  mkdirSync(join(sdk, 'Core', 'include'), { recursive: true })
  writeFileSync(join(sdk, 'Core', 'include', 'Live2DCubismCore.h'), '//')
  let report = await inspectSetup(deps)
  let byId = Object.fromEntries(report.steps.map((step) => [step.id, step]))
  assert.equal(byId.sdk.status, 'missing')
  assert.match(byId.sdk.detail, /二进制|没找到/)

  // 补齐 Framework + 二进制 → ok
  for (const relative of ['Framework/src/Effect/CubismEyeBlink.cpp', 'Framework/src/Model/CubismModel.cpp',
    'Core/dll/windows/x86_64/Live2DCubismCore.dll', 'Core/dll/windows/x86_64/Live2DCubismCore.lib']) {
    const file = join(sdk, ...relative.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'x')
  }
  writeFileSync(join(sdk, 'cubism-info.yml'), 'version: 5-r.5\n')
  report = await inspectSetup(deps)
  byId = Object.fromEntries(report.steps.map((step) => [step.id, step]))
  assert.equal(byId.sdk.status, 'ok')
  assert.match(byId.sdk.detail, /5-r\.5/)
  rmSync(deps.base, { recursive: true, force: true })
})

test('model 放对位置后就变 ok', async () => {
  const deps = makeDeps()
  mkdirSync(join(deps.dirs.deepfish, 'model', '鱼'), { recursive: true })
  writeFileSync(join(deps.dirs.deepfish, 'model', '鱼', '大肥鱼.model3.json'), '{}')
  const report = await inspectSetup(deps)
  const byId = Object.fromEntries(report.steps.map((step) => [step.id, step]))
  assert.equal(byId.model.status, 'ok')
  assert.match(byId.model.detail, /model3\.json/)
  rmSync(deps.base, { recursive: true, force: true })
})

test('源码树：有 csproj → sources ok；有补丁标记 → patch ok', async () => {
  const deps = makeDeps()
  const src = join(deps.dirs.deepfish, 'src', 'FishPet')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'FishPet.csproj'), '<Project/>')
  writeFileSync(join(src, 'App.cs'), '// deepfish-headless-patch')
  writeFileSync(join(src, 'Recorder.cs'), '// deepfish-headless-patch')
  writeFileSync(join(src, 'Headless.cs'), '// ')
  writeFileSync(join(deps.dirs.deepfish, 'setup.ps1'), '#')
  const report = await inspectSetup(deps)
  const byId = Object.fromEntries(report.steps.map((step) => [step.id, step]))
  assert.equal(byId.sources.status, 'ok')
  assert.equal(byId.patch.status, 'ok')
  // 有源码但还没编译 → build 报缺，并给出自动动作
  assert.equal(byId.build.status, 'missing')
  assert.equal(byId.build.fix.kind, 'auto')
  rmSync(deps.base, { recursive: true, force: true })
})

test('只有二进制（没有源码）时，patch/build 报 unknown 而不是 missing', async () => {
  const deps = makeDeps()
  mkdirSync(join(deps.dirs.deepfish, 'bin'), { recursive: true })
  writeFileSync(join(deps.dirs.deepfish, 'bin', 'FishPet.exe'), 'MZ')
  mkdirSync(join(deps.dirs.deepfish, 'renderer', 'build', 'Release'), { recursive: true })
  writeFileSync(join(deps.dirs.deepfish, 'renderer', 'build', 'Release', 'l2d-render.exe'), 'MZ')
  const report = await inspectSetup(deps)
  const byId = Object.fromEntries(report.steps.map((step) => [step.id, step]))
  assert.equal(byId.sources.status, 'unknown')
  assert.equal(byId.patch.status, 'unknown')
  assert.equal(byId.build.status, 'ok', '运行时 + 渲染器都在就算编译好了')
  rmSync(deps.base, { recursive: true, force: true })
})

test('交互：回车重新检查，好了就进下一项', async () => {
  const deps = makeDeps({ config: { electronVersion: '39.8.10', modelPath: '', displayMode: 'electron' } })
  let electronReady = false
  const checks = async (id) => {
    if (id === 'electron') {
      return electronReady
        ? { id, status: 'ok', detail: '已安装' }
        : { id, status: 'missing', detail: '没装', fix: { kind: 'auto', action: 'electron', label: '装' } }
    }
    return { id, status: 'ok', detail: '好' }
  }
  const io = fakeIo([])
  // 按一次回车：这中间用户自己把 Electron 装好了 → 重新检查变 ok → 全部就绪，正常收尾
  const result = await runWizard({
    deps,
    io: {
      say: io.say,
      ask: async () => {
        electronReady = true
        return ''
      },
    },
    checks,
  })
  assert.equal(result.quit, false, '全部就绪应该正常结束，而不是退出')
  assert.deepEqual(result.done, ['electron'])
  assert.ok(io.lines.some((line) => line.includes('Electron 运行时')))
  assert.ok(io.lines.some((line) => line.includes('零 exe 模式可用')))
  rmSync(deps.base, { recursive: true, force: true })
})

test('交互：b 触发自动动作，成功后该项变 ok', async () => {
  const deps = makeDeps({ config: { electronVersion: '39.8.10', modelPath: '', displayMode: 'electron' } })
  let done = false
  const checks = async (id) => {
    if (id === 'electron' && !done) {
      return { id, status: 'missing', detail: '没装', fix: { kind: 'auto', action: 'electron', label: '装' } }
    }
    return { id, status: 'ok', detail: '好' }
  }
  const io = fakeIo(['b'])
  const result = await runWizard({
    deps,
    io,
    checks,
    run: async () => {
      done = true
      return 0
    },
    installElectron: async () => {
      done = true
      return { ok: true, dir: 'x' }
    },
  })
  assert.deepEqual(result.done, ['electron'])
  assert.ok(io.lines.some((line) => line.includes('✓')))
  rmSync(deps.base, { recursive: true, force: true })
})

test('交互：s 跳过会被记住，下次不再问', async () => {
  const deps = makeDeps()
  const checks = async (id) => (id === 'model'
    ? { id, status: 'missing', detail: '没模型', fix: { kind: 'manual', label: '放模型' } }
    : { id, status: 'ok', detail: '好' })
  const io = fakeIo(['s'])
  const result = await runWizard({ deps, io, checks, native: true })
  assert.deepEqual(result.skipped, ['model'])
  assert.deepEqual(loadSkips(deps), ['model'])
  // 再体检一次：model 仍 missing，但已跳过 → ready
  const report = await inspectSetup(deps, checks)
  assert.equal(report.ready, true)
  assert.ok(report.skipped.includes('model'))
  // 清掉跳过记录
  clearSkip(deps, 'model')
  assert.deepEqual(loadSkips(deps), [])
  rmSync(deps.base, { recursive: true, force: true })
})

test('交互：o 打开链接、f 打开目录、c 显示命令、q 退出', async () => {
  const deps = makeDeps()
  const checks = async (id) => (id === 'sdk'
    ? { id, status: 'missing', detail: '没 SDK', fix: { kind: 'manual', url: 'https://example.com/sdk', open: join(deps.base, 'sdk'), command: 'winget install x' } }
    : { id, status: 'ok', detail: '好' })
  const io = fakeIo(['o', 'f', 'c', 'q'])
  // 关键：注入 opener。不注入的话这里会真的在桌面上弹出标签页/资源管理器
  //（曾经就是这么坑到用户的：单元测试按了 o，浏览器开了一堆 example.com/sdk）。
  const opened = []
  const result = await runWizard({
    deps,
    io,
    checks,
    native: true,
    open: (target) => {
      opened.push(target)
      return true
    },
  })
  assert.equal(result.quit, true)
  assert.deepEqual(opened, ['https://example.com/sdk', join(deps.base, 'sdk')], 'o 和 f 各打开一次，顺序要对')
  assert.ok(io.lines.some((line) => line.includes('winget install x')), 'c 应该把命令打出来')
  rmSync(deps.base, { recursive: true, force: true })
})

test('openTarget：DEEP_PET_NO_OPEN=1 时绝不弹窗', () => {
  const before = process.env.DEEP_PET_NO_OPEN
  process.env.DEEP_PET_NO_OPEN = '1'
  try {
    assert.equal(openTarget('https://example.com/sdk'), false)
    assert.equal(openTarget('https://example.com/sdk', { open: () => true }), false, '环境变量优先于注入')
  } finally {
    if (before === undefined) delete process.env.DEEP_PET_NO_OPEN
    else process.env.DEEP_PET_NO_OPEN = before
  }
})

test('交互：manual 步骤不提供「你来帮我做」', async () => {
  const deps = makeDeps()
  const checks = async (id) => (id === 'sdk'
    ? { id, status: 'missing', detail: '没 SDK', fix: { kind: 'manual', url: 'https://example.com' } }
    : { id, status: 'ok', detail: '好' })
  const io = fakeIo(['q'])
  await runWizard({ deps, io, checks, native: true })
  const block = io.lines.join('\n')
  assert.ok(!block.includes('[b] 你来帮我做'), '手动步骤不该出现自动动作选项')
  assert.ok(block.includes('[s] 先跳过'))
  rmSync(deps.base, { recursive: true, force: true })
})

test('printReport：零 exe 可用时提示可选，要原生时才说「下一项」', async () => {
  const deps = makeDeps()
  // 只有 build 缺 → 默认（auto）它是可选，零 exe 已经能用
  const report = await inspectSetup(deps, async (id) => (id === 'build'
    ? { id, status: 'missing', detail: '缺渲染器' }
    : { id, status: 'ok', detail: '好' }))
  const io = fakeIo([])
  printReport(report, io)
  const text = io.lines.join('\n')
  assert.ok(text.includes('[✓]'))
  assert.ok(text.includes('[✗]'))
  assert.ok(text.includes('可选'), '缺的可选项要标出来')
  assert.ok(text.includes('零 exe 模式可用'))
  assert.ok(text.includes('Live2D'), '应该告诉用户装什么才有 Live2D')

  // 明确要原生 → build 变成必需，报「下一项」
  const native = await inspectSetup({ ...deps, config: { ...deps.config, runtimeMode: 'native' } }, async (id) => (id === 'build'
    ? { id, status: 'missing', detail: '缺渲染器' }
    : { id, status: 'ok', detail: '好' }))
  const io2 = fakeIo([])
  printReport(native, io2)
  assert.ok(io2.lines.join('\n').includes('下一项'))
  rmSync(deps.base, { recursive: true, force: true })
})

test('addSkip 是幂等的', () => {
  const deps = makeDeps()
  addSkip(deps, 'sdk')
  addSkip(deps, 'sdk')
  assert.deepEqual(loadSkips(deps), ['sdk'])
  assert.ok(existsSync(join(deps.dirs.data, 'setup-skips.json')))
  assert.ok(JSON.parse(readFileSync(join(deps.dirs.data, 'setup-skips.json'), 'utf8')).includes('sdk'))
  rmSync(deps.base, { recursive: true, force: true })
})
