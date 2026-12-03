/**
 * Live2D 模型库：找到模型、读 model3.json、把相对引用解析成"能给浏览器取的文件清单"。
 *
 * 约定（和原生路径一致）：模型放在运行时根目录的 `model/` 下，任意层级，
 * 只要有一个 `*.model3.json`。用户给的包里通常多套一层目录，这里不关心。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve, sep } from 'node:path'

/**
 * 在目录里找 `*.model3.json`（BFS，跳过太大/无关的目录）。
 * @param {string} root 起始目录。
 * @param {number} [maxDepth] 最大深度。
 * @returns {string | null} 绝对路径。
 */
export function findModelJson(root, maxDepth = 4) {
  if (!existsSync(root)) return null
  /** @type {{ dir: string, depth: number }[]} */
  const queue = [{ dir: root, depth: 0 }]
  while (queue.length) {
    const { dir, depth } = queue.shift()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.model3.json')) return join(dir, entry.name)
    }
    if (depth >= maxDepth) continue
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  return null
}

/**
 * 读一个模型并把引用解析成相对路径清单。
 * @param {string} modelJson 绝对路径。
 * @returns {any} 模型描述；读不了返回 null。
 */
export function readModel(modelJson) {
  let json
  try {
    json = JSON.parse(readFileSync(modelJson, 'utf8'))
  } catch {
    return null
  }
  const refs = json.FileReferences ?? {}
  const dir = dirname(modelJson)
  const rel = (file) => (typeof file === 'string' ? normalize(join(dir, file)).replace(/\\/g, '/') : null)
  const moc = rel(refs.Moc)
  const textures = (Array.isArray(refs.Textures) ? refs.Textures : []).map(rel)
  const physics = refs.Physics ? rel(refs.Physics) : null
  const exists = (file) => !!file && existsSync(file)
  return {
    name: modelJson.split(/[\\/]/).pop().replace(/\.model3\.json$/i, ''),
    modelJson,
    dir,
    version: json.Version ?? 3,
    moc,
    mocOk: exists(moc),
    textures,
    texturesOk: textures.length > 0 && textures.every(exists),
    physics: exists(physics) ? physics : null,
    groups: Array.isArray(json.Groups) ? json.Groups : [],
    size: exists(moc) ? statSync(moc).size : 0,
    // 给页面用的相对路径（相对模型目录，统一用 /）
    refs: {
      moc: refs.Moc ?? null,
      textures: Array.isArray(refs.Textures) ? refs.Textures : [],
      physics: refs.Physics ?? null,
    },
  }
}

/**
 * 找到一个可用模型。
 * @param {{ root: string, modelPath?: string }} options 运行时根目录与显式路径。
 * @returns {any} 模型描述或 null。
 */
export function locateModel(options) {
  const explicit = options.modelPath && existsSync(options.modelPath) ? options.modelPath : null
  const modelJson = explicit ?? findModelJson(join(options.root, 'model'))
  if (!modelJson) return null
  const model = readModel(modelJson)
  return model && model.mocOk ? model : null
}

/**
 * 把请求路径安全地映射到模型目录里的文件。
 * @param {string} modelDir 模型目录（绝对）。
 * @param {string} requested 请求的相对路径。
 * @returns {string | null} 安全的绝对路径；越界/不存在返回 null。
 */
export function resolveModelFile(modelDir, requested) {
  if (typeof requested !== 'string' || !requested) return null
  const decoded = decodeURIComponent(requested)
  if (decoded.includes('\0')) return null
  const target = resolve(modelDir, decoded)
  const base = resolve(modelDir)
  if (target !== base && !target.startsWith(base + sep)) return null
  return existsSync(target) && statSync(target).isFile() ? target : null
}

/**
 * 给模型文件挑 Content-Type。
 * @param {string} file 文件名。
 * @returns {string} MIME。
 */
export function mimeOf(file) {
  const lower = file.toLowerCase()
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.moc3')) return 'application/octet-stream'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  return 'application/octet-stream'
}

/**
 * 相对模型目录的 POSIX 路径（页面据此拼 URL）。
 * @param {string} modelDir 模型目录。
 * @param {string} file 绝对路径。
 * @returns {string} 相对路径。
 */
export function toModelUrl(modelDir, file) {
  return relative(modelDir, file).split(sep).join('/')
}
