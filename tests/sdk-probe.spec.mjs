/**
 * Cubism SDK 探测（单元）：不依赖真实 SDK，用临时目录造各种「半残」形态。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { SDK_REQUIRED, findSdk, probeSdkDir, probeSdkEntries, readSdkVersion } from '../src/sdk-probe.js'

/** 写一个空文件（顺带建目录）。 */
function touch(file) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, 'x')
}

/** 造一个完整 SDK。 */
function makeSdk(root, version = '5-r.5') {
  for (const relative of SDK_REQUIRED) touch(join(root, ...relative.split('/')))
  touch(join(root, 'Core', 'dll', 'windows', 'x86_64', 'Live2DCubismCore.dll'))
  touch(join(root, 'Core', 'dll', 'windows', 'x86_64', 'Live2DCubismCore.lib'))
  mkdirSync(join(root, 'Samples'), { recursive: true })
  writeFileSync(join(root, 'cubism-info.yml'), `id: 12\nversion: ${version}\n`)
  return root
}

test('完整 SDK：ok + buildable + 版本号', () => {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-sdk-'))
  try {
    const sdk = makeSdk(join(base, 'CubismSdkForNative-5-r.5'))
    const probe = probeSdkDir(sdk)
    assert.equal(probe.ok, true)
    assert.equal(probe.buildable, true)
    assert.equal(probe.version, '5-r.5')
    assert.deepEqual(probe.missing, [])
    assert.equal(probe.hasBinary, true)
    assert.equal(readSdkVersion(sdk), '5-r.5')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('只有头文件：ok 但不可编译（缺二进制）', () => {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-sdk-'))
  try {
    const sdk = join(base, 'sdk')
    for (const relative of SDK_REQUIRED) touch(join(sdk, ...relative.split('/')))
    const probe = probeSdkDir(sdk)
    assert.equal(probe.ok, true)
    assert.equal(probe.buildable, false, '没有 dll/lib 不该算可编译')
    assert.equal(probe.hasBinary, false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('残缺 SDK：列出缺哪些文件', () => {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-sdk-'))
  try {
    const sdk = join(base, 'sdk')
    touch(join(sdk, 'Core', 'include', 'Live2DCubismCore.h'))
    const probe = probeSdkDir(sdk)
    assert.equal(probe.ok, false)
    assert.ok(probe.missing.length >= 2)
    assert.ok(probe.missing.some((file) => file.includes('Framework/src')))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('findSdk 能在多层目录里找到，也能报「只有 zip」', () => {
  const base = mkdtempSync(join(tmpdir(), 'deepfish-sdk-'))
  try {
    // 1) 解压到深层目录
    makeSdk(join(base, 'sdk', 'CubismSdkForNative-5-r.5'))
    const hit = findSdk(join(base, 'sdk'))
    assert.equal(hit.ok, true)
    assert.equal(hit.version, '5-r.5')

    // 2) 只有 zip
    const other = mkdtempSync(join(tmpdir(), 'deepfish-sdk-'))
    try {
      writeFileSync(join(other, 'CubismSdkForNative-5-r.5.zip'), 'PK')
      const zipOnly = findSdk(other)
      assert.equal(zipOnly.ok, false)
      assert.equal(zipOnly.zipOnly, true)
      assert.match(zipOnly.candidates[0], /CubismSdkForNative-5-r\.5\.zip$/)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('probeSdkEntries：只看 zip 清单也能判断', () => {
  const prefix = 'CubismSdkForNative-5-r.5/'
  const names = SDK_REQUIRED.map((relative) => prefix + relative)
  names.push(prefix + 'cubism-info.yml')
  const ok = probeSdkEntries(names, prefix)
  assert.equal(ok.ok, true)

  const broken = probeSdkEntries(names.slice(1), prefix)
  assert.equal(broken.ok, false)
  assert.equal(broken.missing.length, 1)
})
