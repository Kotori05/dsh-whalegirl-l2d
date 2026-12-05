import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'
import { inflateRaw } from 'node:zlib'
import { readModel } from './model-library.js'

export const MODEL_IMPORT_LIMITS = Object.freeze({
  maxInputBytes: 128 * 1024 * 1024,
  maxFiles: 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxExtractedBytes: 256 * 1024 * 1024,
  maxManifestBytes: 1024 * 1024,
  maxPathBytes: 1024,
})

export class ModelImportError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ModelImportError'
    this.code = code
  }
}

const limits = MODEL_IMPORT_LIMITS
const inflate = promisify(inflateRaw)
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const modelSuffix = /\.model3\.json$/i
const textureSuffix = /\.(?:png|jpe?g|webp)$/i
const soundSuffix = /\.(?:wav|ogg|mp3)$/i
const assetSuffix = /\.(?:json|moc3|png|jpe?g|webp|wav|ogg|mp3)$/i
const executableSuffix = /\.(?:html?|xhtml|shtml|svgz?|js|mjs|cjs|jsx|ts|tsx|wasm|exe|dll|sys|com|msi|msp|scr|cmd|bat|ps1|psm1|vbs|vbe|jse|wsf|wsh|hta|lnk|url|sh|bash|zsh|fish|py|rb|pl|php|jar|app|scpt|command|desktop)$/i
const deviceName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value >>> 0
})
// ZIP's default legacy filename encoding, for entries without the UTF-8 flag or Unicode path extra field.
const cp437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ '

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

function invalidZip() {
  return new ModelImportError('invalid-archive', 'The ZIP archive is damaged or uses an unsupported format.')
}

function overLimit() {
  return new ModelImportError('limit-exceeded', 'The selected model exceeds the import size or file count limit.')
}

function safePath(value, directory = false) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limits.maxPathBytes) {
    throw new ModelImportError('unsafe-path', 'The selection contains an invalid or unsafe file path.')
  }
  let path = value.replace(/\\/g, '/')
  if (directory && path.endsWith('/')) path = path.slice(0, -1)
  const parts = path.split('/')
  // Reject encoded path segments as well as aliases interpreted specially by Windows.
  const unsafePart = (part) => !part || Buffer.byteLength(part) > 255
    || /[\x00-\x1f\x7f<>:"|?*\uD800-\uDFFF]|[ .]$|%[0-9a-f]{2}/iu.test(part)
    || deviceName.test(part.split('.')[0].trimEnd())
  if (parts.length > 32 || parts.some(unsafePart)) {
    throw new ModelImportError('unsafe-path', 'The selection contains an invalid or unsafe file path.')
  }
  return path
}

function zipName(rawName, extra, flags) {
  let name
  try {
    name = utf8.decode(rawName)
  } catch {
    if (flags & 0x0800) throw invalidZip()
    name = Array.from(rawName, (byte) => (byte < 128 ? String.fromCharCode(byte) : cp437[byte - 128])).join('')
  }
  let unicodeName
  for (let offset = 0; offset < extra.length;) {
    if (offset + 4 > extra.length) throw invalidZip()
    const tag = extra.readUInt16LE(offset)
    const size = extra.readUInt16LE(offset + 2)
    const data = offset + 4
    if (data + size > extra.length || tag === 0x0001) throw invalidZip()
    if (tag === 0x7075 && size >= 5 && extra[data] === 1 && extra.readUInt32LE(data + 1) === crc32(rawName)) {
      if (unicodeName !== undefined) throw invalidZip()
      try {
        unicodeName = utf8.decode(extra.subarray(data + 5, data + size))
      } catch {
        throw invalidZip()
      }
    }
    offset = data + size
  }
  if ((flags & 0x0800) && unicodeName !== undefined && unicodeName !== name) throw invalidZip()
  return { name, unicodeName }
}

function zipEnd(zip) {
  for (let offset = zip.length - 22; offset >= Math.max(0, zip.length - 65557); offset--) {
    if (zip.readUInt32LE(offset) === 0x06054b50 && offset + 22 + zip.readUInt16LE(offset + 20) === zip.length) {
      return offset
    }
  }
  throw invalidZip()
}

function zipLocalRange(zip, centralStart, entry) {
  const { offset, flags, method, crc, compressedSize, size, rawName, path, directory } = entry
  if (offset + 30 > centralStart || zip.readUInt32LE(offset) !== 0x04034b50
    || zip.readUInt16LE(offset + 6) !== flags || zip.readUInt16LE(offset + 8) !== method) throw invalidZip()
  const nameLength = zip.readUInt16LE(offset + 26)
  const nameEnd = offset + 30 + nameLength
  const dataStart = nameEnd + zip.readUInt16LE(offset + 28)
  const dataEnd = dataStart + compressedSize
  if (dataEnd > centralStart || !rawName.equals(zip.subarray(offset + 30, nameEnd))) throw invalidZip()
  const { unicodeName } = zipName(rawName, zip.subarray(nameEnd, dataStart), flags)
  if (unicodeName !== undefined && safePath(unicodeName, directory) !== path) throw invalidZip()
  const descriptor = Boolean(flags & 0x0008)
  const fields = [crc, compressedSize, size]
  if (!fields.every((expected, index) => {
    const local = zip.readUInt32LE(offset + 14 + 4 * index)
    return local === expected || (descriptor && local === 0)
  })) throw invalidZip()
  if (!descriptor) return { dataStart, dataEnd, end: dataEnd }
  const matchesDescriptor = (start) => start + 12 <= centralStart
    && fields.every((expected, index) => zip.readUInt32LE(start + 4 * index) === expected)
  if (dataEnd + 4 <= centralStart && zip.readUInt32LE(dataEnd) === 0x08074b50 && matchesDescriptor(dataEnd + 4)) {
    return { dataStart, dataEnd, end: dataEnd + 16 }
  }
  if (!matchesDescriptor(dataEnd)) throw invalidZip()
  return { dataStart, dataEnd, end: dataEnd + 12 }
}

function zipEntries(zip) {
  if (!Buffer.isBuffer(zip)) throw new ModelImportError('invalid-input', 'Expected a ZIP file as binary data.')
  if (zip.length > limits.maxInputBytes) throw overLimit()
  const eocd = zipEnd(zip)
  const count = zip.readUInt16LE(eocd + 10)
  const centralSize = zip.readUInt32LE(eocd + 12)
  const centralStart = zip.readUInt32LE(eocd + 16)
  if (zip.readUInt32LE(eocd + 4) !== 0 || zip.readUInt16LE(eocd + 8) !== count
    || count === 0xffff || centralStart + centralSize !== eocd) throw invalidZip()
  if (count > limits.maxFiles) throw overLimit()
  const entries = []
  let offset = centralStart
  let total = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > eocd || zip.readUInt32LE(offset) !== 0x02014b50) throw invalidZip()
    const flags = zip.readUInt16LE(offset + 8)
    const method = zip.readUInt16LE(offset + 10)
    const crc = zip.readUInt32LE(offset + 16)
    const compressedSize = zip.readUInt32LE(offset + 20)
    const size = zip.readUInt32LE(offset + 24)
    const nameEnd = offset + 46 + zip.readUInt16LE(offset + 28)
    const extraEnd = nameEnd + zip.readUInt16LE(offset + 30)
    const next = extraEnd + zip.readUInt16LE(offset + 32)
    const attrs = zip.readUInt32LE(offset + 38)
    const localOffset = zip.readUInt32LE(offset + 42)
    // Stored and raw DEFLATE are the standard ZIP methods. Only allow their data/UTF-8 flags.
    const allowedFlags = method === 8 ? 0x080e : 0x0808
    if (next > eocd || zip.readUInt16LE(offset + 34) !== 0 || (flags & ~allowedFlags)
      || (method !== 0 && method !== 8) || (method === 0 && compressedSize !== size)) throw invalidZip()
    const rawName = zip.subarray(offset + 46, nameEnd)
    if (!rawName.length || rawName.length > limits.maxPathBytes) throw invalidZip()
    const { name, unicodeName } = zipName(rawName, zip.subarray(nameEnd, extraEnd), flags)
    const unixType = (attrs >>> 16) & 0xf000
    const directory = unixType === 0x4000 || Boolean(attrs & 0x10) || /[\\/]$/.test(unicodeName ?? name)
    if ((attrs & 0x0408) || (unixType && unixType !== (directory ? 0x4000 : 0x8000))) {
      throw new ModelImportError('unsafe-path', 'ZIP entries must be regular files or directories.')
    }
    if (directory && (size !== 0 || crc !== 0)) throw invalidZip()
    safePath(name, directory)
    const path = safePath(unicodeName ?? name, directory)
    // Export archives can include large source artwork. Only runtime assets are inflated.
    if (isModelAsset(path, directory)) {
      total += size
      if (size > limits.maxFileBytes || total > limits.maxExtractedBytes) throw overLimit()
    }
    const range = zipLocalRange(zip, centralStart, {
      offset: localOffset, flags, method, crc, compressedSize, size, rawName, path, directory,
    })
    const read = async () => {
      const compressed = zip.subarray(range.dataStart, range.dataEnd)
      let output = compressed
      if (method === 8) {
        try {
          const result = await inflate(compressed, { maxOutputLength: Math.max(1, size), info: true })
          if (result.engine.bytesWritten !== compressedSize) throw invalidZip()
          output = result.buffer
        } catch {
          throw invalidZip()
        }
      }
      if (output.length !== size || crc32(output) !== crc) throw invalidZip()
      return output
    }
    entries.push({ path, directory, size, read, offset: localOffset, end: range.end })
    offset = next
  }
  if (offset !== eocd) throw invalidZip()
  entries.sort((a, b) => a.offset - b.offset)
  let end = 0
  for (const entry of entries) {
    if (entry.offset < end) throw invalidZip()
    end = entry.end
  }
  return entries
}

function folderEntries(files) {
  if (!Array.isArray(files)) throw new ModelImportError('invalid-input', 'Expected selected files with relative paths and binary data.')
  if (files.length > limits.maxFiles) throw overLimit()
  let total = 0
  return files.map((file) => {
    if (!Buffer.isBuffer(file?.data)) throw new ModelImportError('invalid-input', 'Expected selected files with relative paths and binary data.')
    const { data } = file
    total += data.length
    if (data.length > limits.maxFileBytes || total > limits.maxInputBytes) throw overLimit()
    return { path: safePath(file.path), directory: false, size: data.length, read: async () => data }
  })
}

function isModelAsset(path, directory) {
  return !directory && assetSuffix.test(path) && !path.split('/').some((part) => part.startsWith('.') || part.toUpperCase() === '__MACOSX')
}

function collectAssets(entries) {
  const seen = new Map()
  const assets = new Map()
  // Register explicit and implicit directories to catch file/directory and portable name collisions.
  for (const entry of entries) {
    const parts = entry.path.split('/')
    let path = ''
    for (const [index, part] of parts.entries()) {
      path += (index ? '/' : '') + part
      const explicit = index === parts.length - 1
      const directory = !explicit || entry.directory
      const key = path.toUpperCase().normalize('NFC')
      const previous = seen.get(key)
      if (previous && (previous.path !== path || previous.directory !== directory || (explicit && previous.explicit))) {
        throw new ModelImportError('unsafe-path', 'The selection contains duplicate or conflicting file paths.')
      }
      if (!previous || explicit) seen.set(key, { path, directory, explicit })
    }
    if (entry.directory) continue
    if (executableSuffix.test(entry.path)) {
      throw new ModelImportError('unsafe-path', 'The selection contains a script, executable, or active document.')
    }
    if (isModelAsset(entry.path, entry.directory)) {
      assets.set(entry.path, entry)
    }
  }
  return assets
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validManifest(data, path, assets) {
  let manifest
  try {
    manifest = JSON.parse(utf8.decode(data))
  } catch {
    return false
  }
  if (!record(manifest) || (manifest.Version != null && manifest.Version !== 3) || !record(manifest.FileReferences)) return false
  const refs = manifest.FileReferences
  const dir = posix.dirname(path)
  const hasAsset = (value, suffix) => {
    if (typeof value !== 'string' || !suffix.test(value)) return false
    try {
      const relative = safePath(value.replace(/^(?:\.[\\/])+/, ''))
      return (assets.get(posix.join(dir, relative))?.size ?? 0) > 0
    } catch {
      return false
    }
  }
  const optional = (value, suffix) => value == null || value === '' || hasAsset(value, suffix)
  if (!hasAsset(refs.Moc, /\.moc3$/i) || !Array.isArray(refs.Textures) || !refs.Textures.length
    || refs.Textures.length > limits.maxFiles || !refs.Textures.every((texture) => hasAsset(texture, textureSuffix))) return false
  if (!optional(refs.Physics, /\.physics3\.json$/i) || !optional(refs.Pose, /\.pose3\.json$/i)
    || !optional(refs.DisplayInfo, /\.cdi3\.json$/i) || !optional(refs.UserData, /\.userdata3\.json$/i)) return false
  if (refs.Expressions != null && (!Array.isArray(refs.Expressions)
    || !refs.Expressions.every((expression) => record(expression) && hasAsset(expression.File, /\.exp3\.json$/i)))) return false
  if (refs.Motions != null && (!record(refs.Motions) || !Object.values(refs.Motions).every((group) => Array.isArray(group)
    && group.every((motion) => record(motion) && hasAsset(motion.File, /\.motion3\.json$/i) && optional(motion.Sound, soundSuffix))))) return false
  return true
}

async function selectModel(assets) {
  const score = (path) => (posix.basename(path).toLowerCase() === '大肥鱼.model3.json' ? 0 : 1)
  const depth = (path) => path.split('/').length
  const candidates = [...assets.values()].filter(({ path }) => modelSuffix.test(path))
  candidates.sort((a, b) => score(a.path) - score(b.path) || depth(a.path) - depth(b.path)
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const candidate of candidates) {
    if (candidate.size === 0 || candidate.size > limits.maxManifestBytes) continue
    const data = await candidate.read()
    if (validManifest(data, candidate.path, assets)) return { path: candidate.path, data }
  }
  throw new ModelImportError('invalid-model', 'No complete Live2D model was found. Include a model3.json file and all its referenced assets.')
}

async function checkDirectory(path) {
  const info = await lstat(path)
  // On Windows lstat can report the target directory for a junction. Check the canonical path too.
  const actual = await realpath(path)
  const expected = join(await realpath(dirname(path)), basename(path))
  const samePath = process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath) {
    throw new ModelImportError('storage-error', 'The model import data directory is unavailable.')
  }
}

/**
 * Persist a new Live2D model below dataDir/model-imports and return its explicit model-library path.
 * Supply either a ZIP Buffer, or { path, data: Buffer } entries from a file/directory picker.
 * The caller owns switching any active model selection after this function succeeds.
 */
export async function importModel({ dataDir, zip, files } = {}) {
  if (typeof dataDir !== 'string' || !dataDir || ((zip === undefined) === (files === undefined))) {
    throw new ModelImportError('invalid-input', 'Select a ZIP file or a set of model files.')
  }
  const assets = collectAssets(zip === undefined ? folderEntries(files) : zipEntries(zip))
  const model = await selectModel(assets)
  const dir = posix.dirname(model.path)
  const prefix = dir === '.' ? '' : `${dir}/`
  const root = resolve(dataDir)
  const imports = join(root, 'model-imports')
  let generation
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    await checkDirectory(root)
    await mkdir(imports, { recursive: true, mode: 0o700 })
    await checkDirectory(imports)
    generation = await mkdtemp(join(imports, 'model-'))
    const staging = join(generation, '.staging')
    await mkdir(staging, { mode: 0o700 })
    for (const entry of assets.values()) {
      if (!entry.path.startsWith(prefix)) continue
      const relative = entry.path.slice(prefix.length)
      const target = join(staging, ...relative.split('/'))
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      const data = entry.path === model.path ? model.data : await entry.read()
      await writeFile(target, data, { flag: 'wx', mode: 0o600 })
    }
    const entryName = posix.basename(model.path)
    const descriptor = readModel(join(staging, entryName))
    if (!descriptor?.mocOk || !descriptor.texturesOk) {
      throw new ModelImportError('invalid-model', 'The imported model files could not be opened.')
    }
    const published = join(generation, 'model')
    await rename(staging, published)
    return { modelPath: join(published, entryName), name: descriptor.name }
  } catch (error) {
    if (generation) await rm(generation, { recursive: true, force: true }).catch(() => {})
    if (error instanceof ModelImportError) throw error
    throw new ModelImportError('storage-error', 'The model could not be saved to the DeepFish data directory.', { cause: error })
  }
}
