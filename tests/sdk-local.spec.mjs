/**
 * 本地真实 SDK 的集成测试（**用户自己下载的 Cubism SDK for Native**）。
 *
 * 这里验证的是「拿到真 SDK 之后，插件真的能用它」：
 *   1. 探测能认出 SDK 版本与架构；
 *   2. 编译渲染器需要的头文件/库真的在；
 *   3. 设置向导的 `sdk` 步骤对这份 SDK 判定为 ok。
 *
 * 找不到 SDK 时整组跳过（CI/别的机器不该因为没下 SDK 而红）。
 * 找的位置依次是：`DEEPFISH_SDK_DIR` → `<插件>/../deepfish-runtime/sdk` → `<DSH_HOME>/deepfish/runtime/deepfish/sdk`。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { findSdk, probeSdkDir } from '../src/sdk-probe.js'
import { checkStep } from '../src/setup-wizard.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')

/** 候选 SDK 根目录。 */
const candidates = [
  process.env.DEEPFISH_SDK_DIR,
  // 插件自带的 runtime/（推荐：整包搬走也能用）
  resolve(pluginRoot, 'runtime', 'sdk'),
  // 旧的并排布局，留着兼容
  resolve(pluginRoot, '..', 'deepfish-runtime', 'sdk'),
  process.env.DSH_HOME ? join(process.env.DSH_HOME, 'deepfish', 'runtime', 'deepfish', 'sdk') : null,
].filter(Boolean)

/** 第一个能找到 SDK 的目录。 */
function locate() {
  for (const dir of candidates) {
    if (!existsSync(dir)) continue
    const found = findSdk(dir)
    if (found.ok) return found
  }
  return null
}

const sdk = locate()
const skip = sdk ? false : `没有本地 Cubism SDK（找过：${candidates.join(' | ')}）`

test('本地 SDK：版本与架构可识别', { skip }, () => {
  assert.match(sdk.version ?? '', /^5/, `版本号看起来不对：${sdk.version}`)
  assert.ok(sdk.dir && existsSync(sdk.dir), 'SDK 目录应该存在')
  assert.equal(sdk.ok, true)
})

test('本地 SDK：编译渲染器需要的东西都在', { skip }, () => {
  const probe = probeSdkDir(sdk.dir)
  assert.deepEqual(probe.missing, [], '不应该缺文件')
  assert.equal(probe.hasBinary, true, `${probe.arch} 的核心 dll/lib 应该都在`)
  assert.ok(probe.binaries[probe.arch]?.length >= 2)
  // Framework 是渲染器的依赖，抽查两个关键实现
  const framework = join(sdk.dir, 'Framework', 'src')
  assert.ok(existsSync(join(framework, 'Model', 'CubismModel.cpp')), '缺 Framework/src/Model/CubismModel.cpp')
  assert.ok(existsSync(join(framework, 'Effect', 'CubismEyeBlink.cpp')), '缺 Framework/src/Effect/CubismEyeBlink.cpp')
})

test('本地 SDK：设置向导的 sdk 步骤判定为 ok', { skip }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'deepfish-sdk-home-'))
  // SDK 放在 <runtime>/sdk/<SDK 目录>/，所以运行时应是 SDK 目录的上上层
  const runtimeRoot = dirname(dirname(sdk.dir))
  const deps = {
    config: { electronVersion: '39.8.10', modelPath: '' },
    dirs: { data: join(home, 'data'), deepfish: runtimeRoot },
    pluginRoot,
    log: null,
    env: {},
  }
  try {
    const step = await checkStep('sdk', deps)
    assert.equal(step.status, 'ok', `向导应该认这份 SDK，实际：${step.detail}`)
    assert.match(step.detail, /Cubism SDK 5/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
