/**
 * 本地渲染器的端到端测试（用**用户自己下的 SDK 编出来的** `l2d-render.exe`）。
 *
 * 验证的是真正跑得通：
 *   1. 单帧模式 `--png` 能出图（PNG 头 + 尺寸对得上）；
 *   2. 流模式 `--pipe` 吐出来的是合法 L2DF 帧（帧头魔数、尺寸、像素非空）。
 *
 * 找不到渲染器/模型时整组跳过。定位顺序：
 *   `DEEPFISH_RENDERER` → `<插件>/../deepfish-runtime/renderer/build/Release/l2d-render.exe`
 *   `DEEPFISH_MODEL`    → `<插件>/../deepfish-runtime/model/**\/*.model3.json`
 */
import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { FRAME_MAGIC, FrameParser } from '../src/l2df.js'
import { locateModel } from '../src/model-library.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
// 插件自带的 runtime/ 优先；旧的并排 deepfish-runtime 留着兼容
const runtimeRoot = existsSync(join(pluginRoot, 'runtime', 'renderer')) ? join(pluginRoot, 'runtime') : resolve(pluginRoot, '..', 'deepfish-runtime')

/** 渲染器候选路径。 */
const rendererCandidates = [
  process.env.DEEPFISH_RENDERER,
  join(runtimeRoot, 'renderer', 'build', 'Release', 'l2d-render.exe'),
].filter(Boolean)

const renderer = rendererCandidates.find((file) => existsSync(file))
const model = renderer ? locateModel({ root: runtimeRoot, modelPath: process.env.DEEPFISH_MODEL ?? '' }) : null
const skip = renderer && model ? false : `没有本地渲染器或模型（找过：${rendererCandidates.join(' | ')}）`

/** 跑渲染器，stdout/stderr 各自重定向到文件（沙箱里不能开管道；混在一起会污染帧数据）。 */
function runRenderer(args, seconds) {
  const dir = mkdtempSync(join(tmpdir(), 'deepfish-l2d-'))
  const outFile = join(dir, 'out.bin')
  const errFile = join(dir, 'err.txt')
  const outFd = openSync(outFile, 'w')
  const errFd = openSync(errFile, 'w')
  const started = Date.now()
  try {
    const result = spawnSync(renderer, args, {
      stdio: ['ignore', outFd, errFd],
      timeout: seconds * 1000,
      windowsHide: true,
    })
    return {
      dir,
      outFile,
      errFile,
      status: result.status,
      signal: result.signal,
      error: result.error,
      elapsed: ((Date.now() - started) / 1000).toFixed(1),
      stderr: () => {
        try {
          return readFileSync(errFile, 'utf8').trim().slice(-700)
        } catch {
          return '(读不到 stderr)'
        }
      },
    }
  } finally {
    closeSync(outFd)
    closeSync(errFd)
  }
}

/** 出图的断言（失败时把渲染器自己的 stderr 带上，不然只能瞎猜）。 */
function assertPng(png, out) {
  if (!existsSync(png)) {
    assert.fail(`没有产出 png（退出码 ${out.status}，信号 ${out.signal ?? '无'}，耗时 ${out.elapsed}s）\n`
      + `渲染器 stderr：\n${out.stderr() || '(空)'}`)
  }
  const bytes = readFileSync(png)
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG 魔数不对')
  // IHDR 里带尺寸：宽度在 16..20，高度在 20..24（大端）
  assert.equal(bytes.readUInt32BE(16), 256)
  assert.equal(bytes.readUInt32BE(20), 320)
  assert.ok(statSync(png).size > 4000, `文件太小，可能是空白图：${statSync(png).size}`)
  assert.equal(out.status, 0, `渲染器退出码 ${out.status}，stderr：${out.stderr()}`)
}

test('本地渲染器：单帧 --png 出图', { skip, timeout: 300000 }, (t) => {
  const dirs = []
  /** 建一个可写目录（系统 temp 优先，不行就退到插件目录）。 */
  const makeDir = (base, prefix) => {
    try {
      const dir = mkdtempSync(join(base, prefix))
      dirs.push(dir)
      return dir
    } catch {
      return null
    }
  }
  const attempts = [makeDir(tmpdir(), 'deepfish-png-'), makeDir(pluginRoot, '.tmp-png-')].filter(Boolean)
  if (!attempts.length) {
    t.skip('没有可写目录，跑不了 --png')
    return
  }
  const args = (png) => ['--model', model.modelJson, '--png', png, '--width', '256', '--height', '320', '--texscale', '0.25', '--warm', '2', '--masksize', '1024']
  const logs = []
  let out = null
  try {
    for (const dir of attempts) {
      const png = join(dir, 'frame.png')
      // 失败就再来一次（冷启动/驱动初始化慢）
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        out = runRenderer(args(png), 150)
        if (existsSync(png)) {
          assertPng(png, out)
          return
        }
        logs.push(`第 ${attempts.indexOf(dir) + 1} 个目录、第 ${attempt} 次（退出码 ${out.status}，耗时 ${out.elapsed}s）：\n${out.stderr() || '(空)'}`)
        rmSync(out.dir, { recursive: true, force: true })
        // 权限问题换下一个目录；其它错误重试一次就够
        if (/0x80070005/.test(logs.at(-1)) && attempt === 1) break
      }
    }
    const text = logs.join('\n')
    if (/0x80070005/.test(text)) {
      // 系统拒绝让这个 exe 写文件（受控文件夹/杀软/ACL）——是环境限制，不是插件缺陷
      t.skip(`系统拒绝渲染器写 PNG（E_ACCESSDENIED 0x80070005）；用 --pipe 用例验证画面即可\n${text}`)
      return
    }
    assert.fail(`没产出 png\n${text}`)
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    if (out) rmSync(out.dir, { recursive: true, force: true })
  }
})

test('本地渲染器：--pipe 吐出合法 L2DF 帧', { skip, timeout: 180000 }, () => {
  // 只跑几秒：够loading + 出几帧就够验证协议了（加载 4096 贴图本身要十几秒）
  const out = runRenderer(
    ['--model', model.modelJson, '--pipe', '--fps', '30', '--width', '192', '--height', '256', '--texscale', '0.25'],
    40,
  )
  const { dir, outFile } = out
  try {
    const bytes = readFileSync(outFile)
    assert.ok(bytes.length > 16, `没收到帧（${bytes.length} 字节，退出码 ${out.status}，耗时 ${out.elapsed}s）\n渲染器 stderr：\n${out.stderr() || '(空)'}`)
    assert.equal(bytes.readUInt32LE(0), FRAME_MAGIC, '帧头魔数不是 L2DF')
    const parser = new FrameParser()
    const frames = parser.push(bytes)
    assert.ok(frames.length >= 1, '没有解析出完整帧')
    const frame = frames[0]
    assert.equal(frame.width, 192)
    assert.equal(frame.height, 256)
    assert.equal(frame.pixels.length, 192 * 256 * 4)
    // 至少得画出点东西：统计非零像素
    let nonZero = 0
    for (let i = 3; i < frame.pixels.length; i += 4 * 37) {
      if (frame.pixels[i] !== 0) nonZero += 1
    }
    assert.ok(nonZero > 0, '整帧全透明，说明没画出来')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
