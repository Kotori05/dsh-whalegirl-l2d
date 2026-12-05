/**
 * Live2D 模型库：找到模型、读 model3.json、把相对引用解析成"能给浏览器取的文件清单"。
 *
 * 约定（和原生路径一致）：模型放在运行时根目录的 `model/` 下，任意层级，
 * 只要有一个 `*.model3.json`。用户给的包里通常多套一层目录，这里不关心。
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DEEPFISH_MODEL_FILENAME } from './paths.js'

const MODEL_SUFFIX = /\.model3\.json$/i

/** 在目录里按层查找 `*.model3.json`，跳过隐藏目录、依赖目录及符号链接。 */
function* modelJsons(root, maxDepth) {
  const queue = [{ dir: root, depth: 0 }]
  for (const { dir, depth } of queue) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (entry.isFile() && MODEL_SUFFIX.test(entry.name)) yield join(dir, entry.name)
      if (depth < maxDepth && entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
        queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
      }
    }
  }
}

export function findModelJson(root, maxDepth = 4) {
  return modelJsons(root, maxDepth).next().value ?? null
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
  if (!json?.FileReferences || typeof json.FileReferences !== 'object') return null
  const refs = json.FileReferences
  const dir = dirname(modelJson)
  const asset = (file, suffix) => {
    if (typeof file !== 'string' || !suffix.test(file)) return null
    try {
      const parts = file.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').split('/')
      return resolveModelFile(dir, parts.map(encodeURIComponent).join('/'))
    } catch {
      return null
    }
  }
  const moc = asset(refs.Moc, /\.moc3$/i)
  const textures = (Array.isArray(refs.Textures) ? refs.Textures : [])
    .map((file) => asset(file, /\.(?:png|jpe?g|webp)$/i))
  const physics = asset(refs.Physics, /\.json$/i)
  return {
    name: basename(modelJson).replace(MODEL_SUFFIX, ''),
    modelJson,
    dir,
    version: json.Version ?? 3,
    moc,
    mocOk: moc !== null,
    textures,
    texturesOk: textures.length > 0 && textures.every(Boolean),
    physics,
    groups: Array.isArray(json.Groups) ? json.Groups : [],
    size: moc ? (statSync(moc, { throwIfNoEntry: false })?.size ?? 0) : 0,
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
 * @param {{ root: string, modelPath?: string, standardOnly?: boolean }} options 运行时根目录、显式路径与模型范围。
 * @returns {any} 模型描述或 null。
 */
export function locateModel(options) {
  const { root, modelPath, standardOnly } = options
  const open = (path) => {
    const manifest = resolveModelFile(dirname(path), encodeURIComponent(basename(path)))
    const model = manifest ? readModel(path) : null
    return model?.mocOk && model.texturesOk ? model : null
  }
  const isStandard = (path) => basename(path).toLowerCase() === DEEPFISH_MODEL_FILENAME
  if (typeof modelPath === 'string' && MODEL_SUFFIX.test(modelPath) && (!standardOnly || isStandard(modelPath))) {
    const explicit = open(modelPath)
    if (explicit) return explicit
  }

  let fallback = null
  for (const path of modelJsons(join(root, 'model'), Infinity)) {
    const standard = isStandard(path)
    if (!standard && (standardOnly || fallback)) continue
    const model = open(path)
    if (standard && model) return model
    fallback ??= model
  }
  return fallback
}

/**
 * 把请求路径安全地映射到模型目录里的文件。
 * @param {string} modelDir 模型目录（绝对）。
 * @param {string} requested 请求的相对路径。
 * @returns {string | null} 安全的绝对路径；越界/不存在返回 null。
 */
export function resolveModelFile(modelDir, requested) {
  if (typeof requested !== 'string' || !requested) return null
  try {
    const segments = requested.split('/').map(decodeURIComponent)
    if (segments.some((part) => !part || part === '.' || part === '..' || /[\\/:\x00-\x1f]/.test(part))) return null
    if (!/\.(?:json|moc3|png|jpe?g|webp|wav|ogg|mp3)$/i.test(segments.at(-1))) return null
    const base = realpathSync(modelDir)
    const target = realpathSync(resolve(base, ...segments))
    if (!target.startsWith(base + sep)) return null
    return statSync(target).isFile() ? target : null
  } catch {
    return null
  }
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
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.ogg')) return 'audio/ogg'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  return 'application/octet-stream'
}

export function supplementaryModelFiles(model) {
  const find = (folder, suffix) => {
    const directory = join(model.dir, folder)
    if (!existsSync(directory)) return []
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((entry) => `${folder}/${entry.name}`)
  }
  const tracker = basename(model.modelJson).replace(/\.model3\.json$/i, '.vtube.json')
  return {
    expressions: find('Exp3', '.exp3.json'),
    motions: find('Animation', '.motion3.json'),
    tracker: existsSync(join(model.dir, tracker)) ? tracker : undefined,
  }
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
