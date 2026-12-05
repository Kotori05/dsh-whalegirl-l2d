import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { deflateRawSync } from 'node:zlib'
import test from 'node:test'
import { importModel, MODEL_IMPORT_LIMITS, ModelImportError } from '../src/model-import.js'
import { createModelImportHandler } from '../src/model-import-request.js'
import { locateModel } from '../src/model-library.js'

async function sandbox(t) {
  const root = await mkdtemp(resolve('.test-model-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function model(dir = 'export', name = 'Koi', changes = {}) {
  const prefix = dir ? `${dir}/` : ''
  const refs = { Moc: 'koi.moc3', Textures: ['textures/texture_00.png'], ...changes }
  return [
    { path: `${prefix}${name}.model3.json`, data: Buffer.from(JSON.stringify({ Version: 3, FileReferences: refs })) },
    { path: `${prefix}koi.moc3`, data: Buffer.from('MOC3\0\0\0\0') },
    { path: `${prefix}textures/texture_00.png`, data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64') },
  ]
}

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function archive(entries) {
  const locals = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const { path, data = Buffer.alloc(0), method = 0, attrs = 0, descriptor = false } = entry
    const name = Buffer.from(path)
    const compressed = method === 8 ? deflateRawSync(data) : data
    const crc = entry.crc ?? crc32(data)
    const size = entry.size ?? data.length
    const flags = 0x0800 | (descriptor ? 8 : 0)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(name.length, 26)
    const trailer = Buffer.alloc(descriptor ? 16 : 0)
    if (descriptor) {
      trailer.writeUInt32LE(0x08074b50)
      trailer.writeUInt32LE(crc, 4)
      trailer.writeUInt32LE(compressed.length, 8)
      trailer.writeUInt32LE(size, 12)
    } else {
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(compressed.length, 18)
      local.writeUInt32LE(size, 22)
    }
    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50)
    directory.writeUInt16LE(0x0314, 4)
    directory.writeUInt16LE(20, 6)
    directory.writeUInt16LE(flags, 8)
    directory.writeUInt16LE(method, 10)
    directory.writeUInt32LE(crc, 16)
    directory.writeUInt32LE(compressed.length, 20)
    directory.writeUInt32LE(size, 24)
    directory.writeUInt16LE(name.length, 28)
    directory.writeUInt32LE(attrs, 38)
    directory.writeUInt32LE(offset, 42)
    locals.push(local, name, compressed, trailer)
    central.push(directory, name)
    offset += local.length + name.length + compressed.length + trailer.length
  }
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.reduce((total, chunk) => total + chunk.length, 0), 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...central, eocd])
}

async function rejectsImport(input, code) {
  await assert.rejects(importModel(input), (error) => error instanceof ModelImportError && error.code === code)
}

function json(path, value = {}) {
  return { path, data: Buffer.from(JSON.stringify(value)) }
}

test('persists model and companion assets from stored and deflated ZIP entries', async (t) => {
  const dataDir = await sandbox(t)
  const files = model('包装/模型', '小鱼', {
    Physics: 'koi.physics3.json',
    Expressions: [{ Name: 'default', File: 'Exp3/表情.exp3.json' }],
    Motions: { Idle: [{ File: 'Animation/待机.motion3.json', Sound: 'sounds/idle.wav' }] },
  })
  const zip = archive([
    { path: '包装/模型/', attrs: 0x41ed0010, method: 8 },
    ...files.map((file) => ({ ...file, method: 8, descriptor: true })),
    json('包装/模型/koi.physics3.json'),
    json('包装/模型/Exp3/表情.exp3.json'),
    json('包装/模型/Animation/待机.motion3.json'),
    json('包装/模型/Animation/额外.motion3.json'),
    json('包装/模型/.DS_Store'),
    json('包装/AdvancedARKitSettings.vbridger'),
    { path: '包装/模型/源文件.psd', method: 8, size: MODEL_IMPORT_LIMITS.maxExtractedBytes + 1 },
    { path: '包装/模型/sounds/idle.wav', data: Buffer.from('RIFF') },
  ])
  const { modelPath, name } = await importModel({ dataDir, zip })
  assert.equal(name, '小鱼')
  assert.equal(locateModel({ root: dataDir, modelPath })?.texturesOk, true)
  const dir = dirname(modelPath)
  assert.deepEqual((await readdir(join(dir, 'Animation'))).sort(), ['待机.motion3.json', '额外.motion3.json'])
  assert.deepEqual(await readFile(join(dir, 'textures', 'texture_00.png')), files[2].data)
  await assert.rejects(lstat(join(dir, '.DS_Store')), { code: 'ENOENT' })
  await assert.rejects(lstat(join(dir, '源文件.psd')), { code: 'ENOENT' })
})

test('ZIP upload activates the imported model from private data storage', async (t) => {
  const dataDir = await sandbox(t)
  const zip = archive(model())
  const request = Readable.from([zip])
  request.headers = { 'content-type': 'application/zip', 'content-length': String(zip.length) }
  let selected
  const handle = createModelImportHandler({ dataDir, enabled: () => true, activate: (value) => { selected = value } })
  assert.deepEqual(await handle(request), { status: 200, body: { ok: true, name: 'Koi' } })
  assert.match(selected.modelPath.slice(dataDir.length), /^[/\\]model-imports[/\\]/)
  assert.ok(locateModel({ root: dataDir, modelPath: selected.modelPath }))
})

test('uses deterministic default-name, depth and lexical selection', async (t) => {
  const dataDir = await sandbox(t)
  const defaultFirst = await importModel({ dataDir, files: [...model('a', 'A'), ...model('b/sub', '大肥鱼')] })
  assert.equal(defaultFirst.name, '大肥鱼')
  const validFirst = await importModel({ dataDir, files: [
    ...model('z', 'Z'),
    ...model('a', 'A'),
    ...model('short/nested', 'Depth'),
    ...model('b/sub', '大肥鱼', { Physics: 'missing.physics3.json' }),
  ] })
  assert.equal(validFirst.name, 'A')
  assert.ok(await lstat(defaultFirst.modelPath))
  assert.notEqual(dirname(defaultFirst.modelPath), dirname(validFirst.modelPath))
})

test('rejects traversal, platform aliases, and executable files before writing', async (t) => {
  const dataDir = await sandbox(t)
  for (const path of ['../escape.png', 'win\\..\\escape.png', '/root.png', '\\\\server\\path.png', 'C:target.png',
    'stream.png:payload', 'assets/%2e%2e/file.png', 'assets/%252e%252e/file.png', 'assets/COM¹.png',
    'assets/NUL .png', 'assets/trailing./image.png', 'script.js', 'index.html', 'image.svg']) {
    await rejectsImport({ dataDir, zip: archive([...model(), json(path)]) }, 'unsafe-path')
  }
  for (const entries of [[json('export/Koi.MODEL3.JSON')], [json('export/koi.moc3/child.png')],
    [json('export/textures/texture_00.png')], [json('export/café.png'), json('export/cafe\u0301.png')]]) {
    await rejectsImport({ dataDir, files: [...model(), ...entries] }, 'unsafe-path')
  }
  assert.deepEqual(await readdir(dataDir), [])
})

test('rejects archive links, damaged records, and expansion limits without replacing an existing model', async (t) => {
  const dataDir = await sandbox(t)
  const previous = await importModel({ dataDir, files: model() })
  const original = await readFile(previous.modelPath)
  const link = { path: 'link.png', data: Buffer.from('../unexpected'), attrs: 0xa1ff0000 }
  await rejectsImport({ dataDir, zip: archive([...model(), link]) }, 'unsafe-path')
  const reparsePoint = { ...link, attrs: 0x0400 }
  await rejectsImport({ dataDir, zip: archive([...model(), reparsePoint]) }, 'unsafe-path')
  const corrupt = { ...model()[2], crc: 0 }
  await rejectsImport({ dataDir, zip: archive([...model().slice(0, 2), corrupt]) }, 'invalid-archive')
  const wrongSize = { ...model()[2], method: 8, size: 1 }
  await rejectsImport({ dataDir, zip: archive([...model().slice(0, 2), wrongSize]) }, 'invalid-archive')
  const huge = { ...wrongSize, size: MODEL_IMPORT_LIMITS.maxFileBytes + 1 }
  await rejectsImport({ dataDir, zip: archive([...model().slice(0, 2), huge]) }, 'limit-exceeded')
  const expansion = Array.from({ length: 5 }, (_, index) => ({
    ...wrongSize, path: `${index}.png`, size: MODEL_IMPORT_LIMITS.maxFileBytes,
  }))
  await rejectsImport({ dataDir, zip: archive(expansion) }, 'limit-exceeded')
  const wrongName = archive(model())
  wrongName[30] = 'X'.charCodeAt(0)
  await rejectsImport({ dataDir, zip: wrongName }, 'invalid-archive')
  const multiple = Array.from({ length: MODEL_IMPORT_LIMITS.maxFiles + 1 }, (_, index) => json(`${index}.json`))
  await rejectsImport({ dataDir, zip: archive(multiple) }, 'limit-exceeded')
  await rejectsImport({ dataDir, files: multiple }, 'limit-exceeded')
  assert.deepEqual(await readFile(previous.modelPath), original)
  assert.equal((await readdir(join(dataDir, 'model-imports'))).length, 1)
})

test('rejects incomplete or unsafe manifests in folder imports', async (t) => {
  const dataDir = await sandbox(t)
  await rejectsImport({ dataDir, files: model().slice(0, 2) }, 'invalid-model')
  for (const changes of [
    { Moc: '../koi.moc3' },
    { Textures: ['textures/%2e%2e/texture_00.png'] },
    { Physics: '/koi.physics3.json' },
    { Expressions: [{ Name: 'unsafe', File: '../unsafe.exp3.json' }] },
    { Motions: { Idle: [{ File: 'idle.motion3.json', Sound: 'https://remote/idle.wav' }] } },
  ]) {
    await rejectsImport({ dataDir, files: [...model('export', 'Koi', changes), json('export/idle.motion3.json')] }, 'invalid-model')
  }
  assert.deepEqual(await readdir(dataDir), [])
})

test('refuses to save through a linked import directory', async (t) => {
  const dataDir = await sandbox(t)
  const outside = await sandbox(t)
  await symlink(outside, join(dataDir, 'model-imports'), 'junction')
  await rejectsImport({ dataDir, files: model() }, 'storage-error')
  assert.deepEqual(await readdir(outside), [])
})
