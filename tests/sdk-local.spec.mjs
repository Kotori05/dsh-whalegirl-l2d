/**
 * 本地真实 SDK 的集成测试（**用户自己下载的 Cubism SDK for Native**）。
 *
 * 这里验证的是「拿到真 SDK 之后，插件真的能用它」：
 *   1. 探测能认出 SDK 版本与架构；
 *   2. 编译渲染器需要的头文件/库真的在。
 *
 * 找不到 SDK 时整组跳过（CI/别的机器不该因为没下 SDK 而红）。
 * 找的位置依次是：`DEEPFISH_SDK_DIR` → `<插件>/../deepfish-runtime/sdk` → `<DSH_HOME>/deepfish/runtime/deepfish/sdk`。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { findSdk, probeSdkDir } from '../src/sdk-probe.js'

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
