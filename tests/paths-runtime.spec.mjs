/**
 * 运行时目录解析的单元测试：**插件自带的 runtime/ 优先**，
 * 这样把整个插件文件夹拷到别处（比如 local-plugins）仍然能用。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { hasRuntimeAssets, resolveRuntimeRoot } from '../src/paths.js'

/** 造一个假插件目录，可选地放点「运行时资产」。 */
function makePlugin(parts = []) {
  const root = mkdtempSync(join(tmpdir(), 'deepfish-paths-'))
  mkdirSync(join(root, 'runtime'), { recursive: true })
  for (const part of parts) {
    mkdirSync(join(root, 'runtime', part), { recursive: true })
    if (part === 'model') writeFileSync(join(root, 'runtime', part, 'x.model3.json'), '{}')
  }
  return root
}

test('有 runtime/model 就当运行时根目录', () => {
  const root = makePlugin(['model'])
  try {
    assert.equal(hasRuntimeAssets(join(root, 'runtime')), true)
    assert.equal(resolveRuntimeRoot({ pluginRoot: root }), join(root, 'runtime'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runtime/ 只有 README 不算资产，退回 DSH_HOME 默认', () => {
  const root = makePlugin([])
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dshhome')
  try {
    assert.equal(hasRuntimeAssets(join(root, 'runtime')), false)
    assert.equal(
      resolveRuntimeRoot({ pluginRoot: root }),
      resolve(join(root, 'dshhome', 'deepfish', 'runtime', 'deepfish')),
    )
  } finally {
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
    rmSync(root, { recursive: true, force: true })
  }
})

test('显式 runtimeDir 永远优先', () => {
  const root = makePlugin(['model'])
  const explicit = join(root, 'somewhere-else')
  try {
    assert.equal(resolveRuntimeRoot({ pluginRoot: root, runtimeDir: explicit }), resolve(explicit))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('sdk / renderer / bin / src 任一存在都算资产', () => {
  for (const part of ['sdk', 'renderer', 'bin', 'src']) {
    const root = makePlugin([part])
    try {
      assert.equal(resolveRuntimeRoot({ pluginRoot: root }), join(root, 'runtime'), `${part} 应该被认出来`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})
