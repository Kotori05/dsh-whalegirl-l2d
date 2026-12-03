/**
 * Cubism SDK 探测：判断用户本地的 SDK 是否**够用来编译渲染器**。
 *
 * 为什么不打包 SDK：Live2D 的 SDK 许可要求用户自己下载并同意条款；插件只做
 * 「告诉你去哪下、放哪儿、缺什么」。
 *
 * 支持两种形态：
 *   · 解压后的目录（`sdk/CubismSdkForNative-5-r.5/...`）
 *   · 原始 zip（`sdk/CubismSdkForNative-5-r.5.zip`）—— 只看文件名清单，不解压
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 编译渲染器必需的东西（相对 SDK 根目录）。 */
export const SDK_REQUIRED = Object.freeze([
  'Core/include/Live2DCubismCore.h',
  'Framework/src/Effect/CubismEyeBlink.cpp',
  'Framework/src/Model/CubismModel.cpp',
])

/** 链接必需的核心二进制（按架构）。 */
export const SDK_CORE_BINARIES = Object.freeze({
  'windows-x64': [
    'Core/dll/windows/x86_64/Live2DCubismCore.dll',
    'Core/dll/windows/x86_64/Live2DCubismCore.lib',
  ],
  'windows-x86': [
    'Core/dll/windows/x86/Live2DCubismCore.dll',
    'Core/dll/windows/x86/Live2DCubismCore.lib',
  ],
})

/**
 * 读 `cubism-info.yml` 里的版本号（读不到就返回 null）。
 * @param {string} dir SDK 根目录。
 * @returns {string | null} 例如 `5-r.5`。
 */
export function readSdkVersion(dir) {
  const file = join(dir, 'cubism-info.yml')
  if (!existsSync(file)) return null
  try {
    const text = readFileSync(file, 'utf8')
    const match = /^version:\s*(\S+)\s*$/m.exec(text)
    return match ? match[1] : null
  } catch {
    return null
  }
}

/**
 * 检查一个 SDK 根目录。
 * @param {string} dir 目录。
 * @returns {any} 探测结果：`{ ok, dir, version, missing, binaries, arch, extra }`。
 */
export function probeSdkDir(dir) {
  const root = resolve(dir)
  const missing = []
  const present = []
  for (const relative of SDK_REQUIRED) {
    const file = join(root, ...relative.split('/'))
    if (existsSync(file) && statSync(file).isFile()) present.push(relative)
    else missing.push(relative)
  }
  /** 找可用的核心二进制。 */
  const arch = process.arch === 'ia32' ? 'windows-x86' : 'windows-x64'
  const binaries = {}
  for (const [key, files] of Object.entries(SDK_CORE_BINARIES)) {
    const found = files.filter((relative) => existsSync(join(root, ...relative.split('/'))))
    if (found.length) binaries[key] = found
  }
  const hasBinary = (binaries[arch] ?? []).length === SDK_CORE_BINARIES[arch].length
  const samples = existsSync(join(root, 'Samples'))
  return {
    ok: missing.length === 0,
    dir: root,
    version: readSdkVersion(root),
    missing,
    present,
    binaries,
    arch,
    hasBinary,
    samples,
    // 编排层需要的信息：能不能编渲染器
    buildable: missing.length === 0 && hasBinary,
  }
}

/**
 * 在目录里找 SDK（解压目录或 zip 都行）。
 * @param {string} root 起始目录（通常是 `<runtime>/sdk`）。
 * @param {number} [maxDepth] 最大深度。
 * @returns {any} 第一个可用 SDK 的探测结果；没有就返回 `{ ok:false, candidates: [] }`。
 */
export function findSdk(root, maxDepth = 3) {
  const base = resolve(root)
  const candidates = []
  /** 递归找 `Core/include/Live2DCubismCore.h` 的兄弟目录。 */
  const walk = (dir, depth) => {
    if (depth > maxDepth) return null
    if (existsSync(join(dir, 'Core', 'include', 'Live2DCubismCore.h'))) return dir
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const hit = walk(join(dir, entry.name), depth + 1)
      if (hit) return hit
    }
    return null
  }
  const hit = existsSync(base) ? walk(base, 0) : null
  if (hit) {
    const probe = probeSdkDir(hit)
    return { ...probe, candidates: [hit] }
  }
  // 只找到 zip：报个「有包但没解压」
  try {
    for (const entry of readdirSync(base)) {
      if (/cubism.*sdk.*native.*\.zip$/i.test(entry)) candidates.push(join(base, entry))
    }
  } catch { /* ignore */ }
  return { ok: false, dir: null, version: null, missing: [], candidates, zipOnly: candidates.length > 0 }
}

/**
 * 列出 zip 里缺什么（不解压，只看清单）。
 * @param {string[]} names zip 内的条目名。
 * @param {string} prefix 顶层目录前缀（如 `CubismSdkForNative-5-r.5/`）。
 * @returns {{ version: string | null, missing: string[], ok: boolean }} 结果。
 */
export function probeSdkEntries(names, prefix = '') {
  const set = new Set(names.map((name) => name.replace(/\\/g, '/')))
  const has = (relative) => set.has(prefix + relative)
  const missing = SDK_REQUIRED.filter((relative) => !has(relative))
  const versionEntry = [...set].find((name) => name === prefix + 'cubism-info.yml')
  let version = null
  if (versionEntry) {
    const match = /CubismSdkForNative-([\d.a-z-]+)/i.exec(versionEntry)
    version = match ? match[1] : null
  }
  return { ok: missing.length === 0, version, missing }
}
