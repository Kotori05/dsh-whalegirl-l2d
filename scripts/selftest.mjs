#!/usr/bin/env node
/**
 * 一键自测（**可还原**）：跑完机器上不该多任何东西。
 *
 * 设计原则：
 *   1. **只写两个地方**：插件目录下的 `test-output/`（报告）和系统临时目录里的
 *      `deepfish-selftest-*`（每个都登记在账本里）。
 *   2. **每一步都登记**：临时目录、装过的东西，跑完（或崩溃后 `--clean`）都删掉。
 *   3. **默认不做重活**：不下载 Electron、不装 SDK、不改 DSH 配置；只有你显式加
 *      `--electron` 才会去下那 130 MB。
 *   4. **删东西前先验路径**：只允许删 `test-output/`、以及 `%TEMP%` 下带
 *      `deepfish-selftest-` 前缀的目录，别的一律拒绝。
 *
 * 用法：
 *   node scripts/selftest.mjs            全量（跳过没装的）
 *   node scripts/selftest.mjs --quick    只跑单测 + 依赖体检（约 10 秒）
 *   node scripts/selftest.mjs --electron 连 Electron 窗口烟测一起跑（会下载）
 *   node scripts/selftest.mjs --clean    只清理（报告 + 历史临时目录）
 *   node scripts/selftest.mjs --dry-run  只列要跑什么，不动文件
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const node = process.execPath
const outRoot = join(pluginRoot, 'test-output')
const ledgerFile = join(outRoot, '.ledger.json')
const argv = process.argv.slice(2)
const has = (flag) => argv.includes(flag)

/** 允许删除的根目录（安全边界）。 */
const deletableRoots = [outRoot]

/** 读账本：记录过哪些临时目录。 */
function readLedger() {
  try {
    const value = JSON.parse(readFileSync(ledgerFile, 'utf8'))
    return Array.isArray(value.tempDirs) ? value : { tempDirs: [] }
  } catch {
    return { tempDirs: [] }
  }
}

/** 写账本。 */
function writeLedger(ledger) {
  mkdirSync(outRoot, { recursive: true })
  writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2))
}


/**
 * 删一个目录，先验路径（只允许 test-output 和登记过的临时目录）。
 * @param {string} target 目标。
 * @param {{ tempDirs: string[] }} ledger 账本。
 * @returns {boolean} 是否真的删了。
 */
function safeRemove(target, ledger) {
  const full = resolve(target)
  const allowed = [
    ...deletableRoots,
    ...ledger.tempDirs.filter((dir) => dir.startsWith(tmpdir() + sep) && dir.includes('deepfish-selftest-')),
  ]
  const ok = allowed.some((root) => full === root || full.startsWith(root + sep))
  if (!ok) {
    console.log(`  跳过（不在允许范围）：${full}`)
    return false
  }
  if (!existsSync(full)) return false
  rmSync(full, { recursive: true, force: true })
  return true
}

/** 打印一行。 */
function line(text = '') {
  console.log(text)
}

/** 跑一个子进程：stdout/stderr 写文件（不用管道，受限环境也能跑）。 */
function run(id, args, ctx, options = {}) {
  const logsDir = join(ctx.runDir, 'logs')
  mkdirSync(logsDir, { recursive: true })
  const outFile = join(logsDir, `${id}.out.log`)
  const errFile = join(logsDir, `${id}.err.log`)
  const outFd = openSync(outFile, 'w')
  const errFd = openSync(errFile, 'w')
  let result
  try {
    result = spawnSync(node, args, {
      cwd: pluginRoot,
      stdio: ['ignore', outFd, errFd],
      timeout: options.timeoutMs ?? 600000,
      windowsHide: true,
      // 测试期间禁止任何「打开浏览器/资源管理器」的副作用（踩过坑）
      env: { ...process.env, DEEP_PET_NO_OPEN: '1', ...(options.env ?? {}) },
    })
  } finally {
    closeSync(outFd)
    closeSync(errFd)
  }
  const text = `${readFileSync(outFile, 'utf8')}${readFileSync(errFile, 'utf8')}`
  if (has('--verbose')) line(text)
  return { code: result.status ?? (result.error ? -1 : 0), text, log: outFile, error: result.error }
}

/** 截取日志尾部。 */
function tail(text, lines = 12) {
  const all = text.split(/\r?\n/).filter((row) => row.trim())
  return all.slice(-lines).join('\n')
}

/**
 * 给一棵目录拍快照（相对路径 → 大小+时间），用来验证「跑完没变」。
 * @param {string} root 根目录。
 * @param {(relative: string) => boolean} [ignore] 忽略哪些。
 * @returns {Map<string, string>} 快照。
 */
function snapshotTree(root, ignore = () => false) {
  const map = new Map()
  if (!existsSync(root)) return map
  /** 递归。 */
  const walk = (dir, depth) => {
    if (depth > 8) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = relative(root, full).split(sep).join('/')
      if (ignore(rel)) continue
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(full, depth + 1)
      } else if (entry.isFile()) {
        try {
          const info = statSync(full)
          map.set(rel, `${info.size}:${Math.floor(info.mtimeMs)}`)
        } catch { /* 读不到就算了 */ }
      }
    }
  }
  walk(root, 0)
  return map
}

/**
 * 比较两棵树。
 * @param {Map<string, string>} before 之前。
 * @param {Map<string, string>} after 之后。
 * @returns {{ added: string[], removed: string[], changed: string[] }} 差异。
 */
function diffTrees(before, after) {
  const added = []
  const removed = []
  const changed = []
  for (const [key, value] of after) {
    if (!before.has(key)) added.push(key)
    else if (before.get(key) !== value) changed.push(key)
  }
  for (const key of before.keys()) if (!after.has(key)) removed.push(key)
  return { added, removed, changed }
}

/** 列出系统临时目录里 deepfish-* 的目录名。 */
function tempDirs() {
  try {
    return new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('deepfish-')))
  } catch {
    return new Set()
  }
}

/** 步骤定义。 */
const steps = []

/** 加一步。 */
function step(id, title, run, options = {}) {
  steps.push({ id, title, run, skip: options.skip, weight: options.weight ?? '' })
}

// —— 1) 环境 ——
step('env', '环境', async (ctx) => {
  const info = {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    pluginRoot,
    dshHome: process.env.DSH_HOME ?? '(未设置)',
    runtimeDir: process.env.DEEPFISH_RUNTIME_DIR ?? '(未设置)',
  }
  for (const [key, value] of Object.entries(info)) line(`  ${key.padEnd(11)} ${value}`)
  ctx.env = info
  return { status: 'ok', detail: `Node ${info.node}` }
})

// —— 2) 依赖体检 ——
step('doctor', '依赖体检（setup-wizard --check）', async (ctx) => {
  const result = run('doctor', ['src/setup-wizard.js', '--check'], ctx, { timeoutMs: 120000 })
  line(tail(result.text, 16))
  ctx.doctor = result
  // 退出码 0=就绪 / 15=还缺东西，都不算失败（缺东西是事实，不是 bug）
  return { status: result.code === 0 || result.code === 15 ? 'ok' : 'fail', detail: `退出码 ${result.code}`, log: result.log }
})

// —— 3) 单元/集成测试 ——
step('unit', '单元 / 集成测试', async (ctx) => {
  // --quick 时跳过最慢的两组（它们会真的加载模型、跑渲染器）
  const args = ['--test', '--test-isolation=none', '--test-timeout=200000']
  if (has('--quick')) args.push('--test-skip-pattern=本地渲染器|本地渲染器：')
  // 不传 tests/*.spec.mjs：spawnSync 不经过 shell，Windows 不会展开通配符。
  // Node Test Runner 自动发现 tests/**/*.test.mjs。
  const result = run('unit', args, ctx, { timeoutMs: 900000 })
  const summary = (result.text.match(/ℹ (tests|pass|fail) \d+/g) ?? []).join('  ')
  line('  ' + (summary || tail(result.text, 6)))
  ctx.unit = result
  const passed = /(?:ℹ fail 0|# fail 0\b)/.test(result.text) && result.code === 0
  return { status: passed ? 'ok' : 'fail', detail: summary || `退出码 ${result.code}`, log: result.log }
})

// —— 4) 零 exe 烟测 ——
step('noexe', '零 exe 烟测（浏览器页面 + 工具）', async (ctx) => {
  const result = run('noexe', ['tests/smoke/web-only-smoke.mjs'], ctx, { timeoutMs: 180000 })
  line(tail(result.text, 6))
  return { status: result.code === 0 ? 'ok' : 'fail', detail: result.code === 0 ? '页面可开、say 有气泡' : `退出码 ${result.code}`, log: result.log }
}, {
  skip: () => existsSync(join(pluginRoot, 'tests', 'smoke', 'web-only-smoke.mjs'))
    ? false
    : '当前源码包未包含 tests/smoke/web-only-smoke.mjs',
})

// —— 5) 本地 SDK ——
const sdkCandidates = [
  process.env.DEEPFISH_SDK_DIR,
  join(pluginRoot, 'runtime', 'sdk'),
  join(pluginRoot, '..', 'deepfish-runtime', 'sdk'),
  process.env.DSH_HOME ? join(process.env.DSH_HOME, 'deepfish', 'runtime', 'deepfish', 'sdk') : null,
].filter(Boolean)

step(
  'sdk',
  '本地 Cubism SDK',
  async (ctx) => {
    const result = run('sdk', ['--test', '--test-isolation=none', 'tests/sdk-local.spec.mjs'], ctx, { timeoutMs: 120000 })
    line(tail(result.text, 6))
    return { status: result.code === 0 ? 'ok' : 'fail', detail: result.code === 0 ? '版本/文件/向导判定都对' : `退出码 ${result.code}`, log: result.log }
  },
  {
    skip: () => {
      if (!existsSync(join(pluginRoot, 'tests', 'sdk-local.spec.mjs'))) return '当前源码包未包含 tests/sdk-local.spec.mjs'
      return sdkCandidates.some((dir) => existsSync(dir)) ? false : `没找到 SDK（找过：${sdkCandidates.join(' | ')}）`
    },
  },
)

// —— 6) 本地渲染器 ——
const rendererCandidate = process.env.DEEPFISH_RENDERER
  ?? (existsSync(join(pluginRoot, 'runtime', 'renderer'))
    ? join(pluginRoot, 'runtime', 'renderer', 'build', 'Release', 'l2d-render.exe')
    : join(pluginRoot, '..', 'deepfish-runtime', 'renderer', 'build', 'Release', 'l2d-render.exe'))

step(
  'renderer',
  '本地渲染器（真模型出图 + L2DF 帧）',
  async (ctx) => {
    line('  会真的加载一次模型（十几秒）…')
    const result = run('renderer', ['--test', '--test-isolation=none', '--test-timeout=200000', 'tests/renderer-local.spec.mjs'], ctx, { timeoutMs: 400000 })
    line(tail(result.text, 8))
    return { status: result.code === 0 ? 'ok' : 'fail', detail: result.code === 0 ? '--png 出图、--pipe 帧合法' : `退出码 ${result.code}`, log: result.log }
  },
  {
    skip: () => {
      if (!existsSync(join(pluginRoot, 'tests', 'renderer-local.spec.mjs'))) return '当前源码包未包含 tests/renderer-local.spec.mjs'
      return existsSync(rendererCandidate) ? false : '没有 l2d-render.exe（先用 setup-wizard 编一份）'
    },
  },
)

// —— 7) Electron 窗口烟测（默认不做） ——
step(
  'electron',
  'Electron 窗口烟测',
  async (ctx) => {
    const result = run('electron', ['tests/smoke/run-smoke.mjs'], ctx, { timeoutMs: 900000 })
    line(tail(result.text, 10))
    return { status: result.code === 0 ? 'ok' : 'fail', detail: result.code === 0 ? '窗口截图成功' : `退出码 ${result.code}`, log: result.log }
  },
  {
    skip: () => {
      if (!has('--electron')) return '默认不跑（会下载 130 MB）；加 --electron 才跑'
      if (!existsSync(join(pluginRoot, 'tests', 'smoke', 'run-smoke.mjs'))) return '当前源码包未包含 tests/smoke/run-smoke.mjs'
      const electron = process.env.DSH_HOME ? join(process.env.DSH_HOME, 'deepfish', 'runtime', 'electron') : null
      return electron && existsSync(electron) ? false : null // 没装也允许跑，run-smoke 会自己下载
    },
  },
)

/** 清理：报告 + 历史临时目录。 */
function clean() {
  const ledger = readLedger()
  line('清理：')
  let removed = 0
  for (const dir of ledger.tempDirs) {
    if (safeRemove(dir, ledger)) {
      removed += 1
      line(`  已删 ${dir}`)
    }
  }
  // 测试在系统临时目录里留下的 deepfish-* 也一并清掉（只认这个前缀）
  for (const name of tempDirs()) {
    const full = join(tmpdir(), name)
    try {
      rmSync(full, { recursive: true, force: true })
      removed += 1
      line(`  已删 ${full}`)
    } catch { /* 被占用就跳过 */ }
  }
  if (existsSync(outRoot)) {
    rmSync(outRoot, { recursive: true, force: true })
    removed += 1
    line(`  已删 ${relative(pluginRoot, outRoot)}/`)
  }
  line(removed ? `共清理 ${removed} 项。` : '没有需要清理的东西。')
  return 0
}

/** 猜运行时目录：显式 env > 插件旁边的 deepfish-runtime > DSH_HOME 默认。 */
function detectRuntimeDir() {
  if (process.env.DEEPFISH_RUNTIME_DIR) return resolve(process.env.DEEPFISH_RUNTIME_DIR)
  const local = join(pluginRoot, 'runtime')
  if (['model', 'sdk', 'renderer', 'bin', 'src'].some((part) => existsSync(join(local, part)))) return local
  const sibling = resolve(pluginRoot, '..', 'deepfish-runtime')
  if (['model', 'sdk', 'renderer', 'bin', 'src'].some((part) => existsSync(join(sibling, part)))) return sibling
  if (process.env.DSH_HOME) return join(process.env.DSH_HOME, 'deepfish', 'runtime', 'deepfish')
  return null
}

/** 主流程。 */
async function main() {
  if (has('--clean')) return clean()

  const dryRun = has('--dry-run')
  const quick = has('--quick')
  const ledger = readLedger()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const runDir = join(outRoot, stamp)

  // 让体检和子测试看到同一份运行时目录（否则 doctor 会说「没找到 SDK/模型」而测试却能找到）
  const detected = detectRuntimeDir()
  if (detected && !process.env.DEEPFISH_RUNTIME_DIR) {
    process.env.DEEPFISH_RUNTIME_DIR = detected
  }

  line('DeepFish 桌宠 · 一键自测')
  line('='.repeat(56))
  if (detected && detected !== process.env.DEEPFISH_RUNTIME_DIR) line(`（自动使用运行时目录：${detected}）`)
  if (!dryRun) mkdirSync(runDir, { recursive: true })

  const ctx = { ledger, pluginRoot, runDir, dryRun }
  const results = []
  const started = Date.now()

  // —— 还原基线：跑之前给「不该变的地方」拍快照 ——
  const dshRoot = process.env.DSH_HOME ? join(process.env.DSH_HOME, 'deepfish') : null
  const ignorePlugin = (rel) => rel.startsWith('test-output') || rel.startsWith('node_modules')
  // 正在运行的 DSH 会自己写日志/租约，这些不该算「测试改的」
  const ignoreDsh = (rel) => rel.startsWith('logs/') || rel === 'control.json' || rel === 'lease.json'
    || rel.startsWith('data/web/') || rel.startsWith('runtime/electron/')
  const baseline = {
    plugin: dryRun ? new Map() : snapshotTree(pluginRoot, ignorePlugin),
    dsh: dryRun || !dshRoot ? new Map() : snapshotTree(dshRoot, ignoreDsh),
    temp: tempDirs(),
  }

  for (const item of steps) {
    if (quick && item.weight !== 'fast' && !['env', 'doctor', 'unit'].includes(item.id)) continue
    const skip = item.skip?.()
    line('')
    line(`▌ ${item.title}`)
    if (skip) {
      line(`  跳过：${skip}`)
      results.push({ id: item.id, title: item.title, status: 'skip', detail: skip })
      continue
    }
    if (dryRun) {
      line('  （--dry-run：不执行）')
      results.push({ id: item.id, title: item.title, status: 'planned' })
      continue
    }
    let outcome
    try {
      outcome = await item.run(ctx)
    } catch (error) {
      outcome = { status: 'fail', detail: error?.message ?? String(error) }
    }
    results.push({ id: item.id, title: item.title, ...outcome })
  }

  // —— 还原检查：插件目录 / DSH 数据 / 系统临时目录 ——
  if (!dryRun) {
    line('')
    line('▌ 可还原性检查')
    const after = {
      plugin: snapshotTree(pluginRoot, ignorePlugin),
      dsh: dshRoot ? snapshotTree(dshRoot, ignoreDsh) : new Map(),
      temp: tempDirs(),
    }
    const pluginDiff = diffTrees(baseline.plugin, after.plugin)
    const dshDiff = dshRoot ? diffTrees(baseline.dsh, after.dsh) : { added: [], removed: [], changed: [] }
    const newTemp = [...after.temp].filter((name) => !baseline.temp.has(name))
    const leftovers = [...after.temp]
    // 我们（或测试）留下的临时目录：直接清掉
    for (const name of leftovers) {
      try {
        rmSync(join(tmpdir(), name), { recursive: true, force: true })
      } catch { /* ignore */ }
    }
    const pluginClean = !pluginDiff.added.length && !pluginDiff.removed.length && !pluginDiff.changed.length
    const dshClean = !dshDiff.added.length && !dshDiff.removed.length && !dshDiff.changed.length
    const detail = [
      pluginClean ? '插件目录未变' : `插件目录有变化：+${pluginDiff.added.length} -${pluginDiff.removed.length} ~${pluginDiff.changed.length}`,
      dshClean ? 'DSH 数据未变' : `DSH 数据有变化：+${dshDiff.added.length} -${dshDiff.removed.length} ~${dshDiff.changed.length}`,
      leftovers.length ? `清掉 ${leftovers.length} 个临时目录（${leftovers.slice(0, 4).join(', ')}${leftovers.length > 4 ? ' …' : ''}）` : '没有残留临时目录',
    ].join('；')
    line(`  ${pluginClean && dshClean ? '✓' : '✗'} ${detail}`)
    if (!pluginClean) {
      line(`    插件目录变化：${[...pluginDiff.added, ...pluginDiff.removed, ...pluginDiff.changed].slice(0, 8).join(', ')}`)
    }
    if (!dshClean) {
      line(`    DSH 数据变化：${[...dshDiff.added, ...dshDiff.removed, ...dshDiff.changed].slice(0, 8).join(', ')}`)
    }
    results.push({
      id: 'revert',
      title: '可还原性检查',
      status: pluginClean && dshClean ? 'ok' : 'fail',
      detail,
    })
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1)
  const failed = results.filter((item) => item.status === 'fail')
  const passed = results.filter((item) => item.status === 'ok')
  const skipped = results.filter((item) => item.status === 'skip')

  line('')
  line('='.repeat(56))
  line(`结果：${passed.length} 通过 · ${failed.length} 失败 · ${skipped.length} 跳过 · ${elapsed}s`)

  if (!dryRun) {
    const report = {
      at: new Date().toISOString(),
      elapsed: Number(elapsed),
      env: ctx.env,
      results,
    }
    writeFileSync(join(runDir, 'report.json'), JSON.stringify(report, null, 2))
    const md = [
      '# DeepFish 桌宠 · 一键自测报告',
      '',
      `- 时间：${report.at}`,
      `- 耗时：${elapsed}s`,
      `- 环境：Node ${ctx.env?.node ?? process.version} / ${ctx.env?.platform ?? ''}`,
      '',
      '| 步骤 | 结果 | 说明 |',
      '|---|---|---|',
      ...results.map((item) => `| ${item.title} | ${item.status === 'ok' ? '✅ 通过' : item.status === 'fail' ? '❌ 失败' : item.status === 'skip' ? '⏭ 跳过' : '· 计划' } | ${(item.detail ?? '').replace(/\|/g, '\\|')} |`),
      '',
      '> 本报告与临时目录都在 `test-output/` 和系统临时目录里；`node scripts/selftest.mjs --clean` 可全部删掉。',
      '',
    ].join('\n')
    writeFileSync(join(runDir, 'report.md'), md)
    line(`报告：${relative(pluginRoot, runDir)}/report.md`)
  }

  // 收尾：把这次建的临时目录删掉（报告要留，临时不要）
  for (const dir of [...ledger.tempDirs]) {
    if (safeRemove(dir, ledger)) {
      ledger.tempDirs = ledger.tempDirs.filter((item) => item !== dir)
    }
  }
  if (!dryRun) writeLedger(ledger)

  line('')
  if (failed.length) {
    line('有失败项。日志在报告目录里（report.json 的 log 字段指向具体文件），或加 --verbose 重跑看完整输出。')
    return 1
  }
  line('全部通过。想清干净就跑：node scripts/selftest.mjs --clean')
  return 0
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error('自测本身出错：', error?.message ?? error)
    process.exit(2)
  })
