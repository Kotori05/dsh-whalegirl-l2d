import { importModel, MODEL_IMPORT_LIMITS, ModelImportError } from './model-import.js'

const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_REQUEST_BYTES = MODEL_IMPORT_LIMITS.maxInputBytes + MAX_MANIFEST_BYTES + 4

async function readUpload(request, limit) {
  if (Number(request.headers['content-length']) > limit) {
    throw new ModelImportError('limit-exceeded', '模型文件超过导入大小限制。')
  }
  const chunks = []
  let length = 0
  // Keep the socket available for an HTTP error response if the request is too large.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) throw new ModelImportError('limit-exceeded', '模型文件超过导入大小限制。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}

function decodeFolder(body) {
  const invalid = () => new ModelImportError('bad-upload', '无法读取模型文件夹，请重新选择。')
  if (body.length < 4) throw invalid()
  const manifestSize = body.readUInt32BE()
  if (manifestSize < 2 || manifestSize > MAX_MANIFEST_BYTES || body.length < 4 + manifestSize) throw invalid()
  let manifest
  try { manifest = JSON.parse(body.toString('utf8', 4, 4 + manifestSize)) } catch { throw invalid() }
  if (!Array.isArray(manifest) || manifest.length > MODEL_IMPORT_LIMITS.maxFiles) throw invalid()
  let offset = 4 + manifestSize
  const files = manifest.map((entry) => {
    if (typeof entry?.path !== 'string' || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        entry.size > MODEL_IMPORT_LIMITS.maxFileBytes || offset + entry.size > body.length) throw invalid()
    const data = body.subarray(offset, offset + entry.size)
    offset += entry.size
    return { path: entry.path, data }
  })
  if (offset !== body.length) throw invalid()
  return files
}

const importDisabled = () => ({ status: 403, body: { ok: false, reason: '自定义 Live2D 模型导入已关闭。' } })

export function createModelImportHandler({ dataDir, activate, log, enabled }) {
  let busy = false
  return async function handleModelImport(request) {
    if (!enabled()) return importDisabled()
    if (busy) return { status: 409, body: { ok: false, reason: '正在导入另一个模型。' } }
    busy = true
    try {
      const type = request.headers['content-type']?.split(';')[0]
      let args
      if (type === 'application/zip') {
        args = { zip: await readUpload(request, MODEL_IMPORT_LIMITS.maxInputBytes) }
      } else if (type === 'application/x-deepfish-model-folder') {
        args = { files: decodeFolder(await readUpload(request, MAX_REQUEST_BYTES)) }
      } else {
        return { status: 415, body: { ok: false, reason: '请选择 ZIP 或完整的模型文件夹。' } }
      }
      if (!enabled()) return importDisabled()
      const model = await importModel({ dataDir, ...args })
      if (!enabled()) return importDisabled()
      await activate(model)
      return { status: 200, body: { ok: true, name: model.name } }
    } catch (error) {
      if (error instanceof ModelImportError) {
        return { status: error.code === 'limit-exceeded' ? 413 : error.code === 'storage-error' ? 500 : 400, body: { ok: false, reason: error.message } }
      }
      log?.warn('模型导入失败', error?.message)
      return { status: 500, body: { ok: false, reason: '无法导入模型。请检查 DSH 数据目录是否可写。' } }
    } finally {
      busy = false
    }
  }
}
