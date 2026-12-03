/**
 * L2DF 协议测试：帧头、分片、错误、命令校验。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FrameParser, FRAME_MAGIC, HEADER_BYTES, checkCommand, encodeFrame, encodeHeader } from '../src/l2df.js'

/** 造一帧可辨认的像素。 */
function pixels(width, height, seed = 0) {
  const buffer = Buffer.alloc(width * height * 4)
  for (let index = 0; index < width * height; index += 1) {
    buffer[index * 4] = (index + seed) % 256
    buffer[index * 4 + 1] = 128
    buffer[index * 4 + 2] = 255 - ((index + seed) % 256)
    buffer[index * 4 + 3] = index % 7 === 0 ? 0 : 255
  }
  return buffer
}

test('帧头是 16 字节，魔数是 L2DF', () => {
  const header = encodeHeader(40, 30)
  assert.equal(header.length, HEADER_BYTES)
  assert.equal(header.readInt32LE(0), FRAME_MAGIC)
  assert.equal(header.readInt32LE(4), 40)
  assert.equal(header.readInt32LE(8), 30)
  assert.equal(header.readInt32LE(12), 0)
})

test('一整帧能原样解析出来', () => {
  const parser = new FrameParser()
  const data = pixels(8, 6)
  const frames = parser.push(encodeFrame(8, 6, data))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].width, 8)
  assert.equal(frames[0].height, 6)
  assert.deepEqual(frames[0].pixels, data)
})

test('一次喂进两帧也能都解析出来', () => {
  const parser = new FrameParser()
  const a = encodeFrame(4, 4, pixels(4, 4, 1))
  const b = encodeFrame(4, 4, pixels(4, 4, 2))
  const frames = parser.push(Buffer.concat([a, b]))
  assert.equal(frames.length, 2)
  assert.notDeepEqual(frames[0].pixels, frames[1].pixels)
})

test('任意切片大小都不影响结果（流式解析）', () => {
  const parser = new FrameParser()
  const whole = encodeFrame(6, 5, pixels(6, 5, 3))
  const collected = []
  for (let offset = 0; offset < whole.length; offset += 7) {
    collected.push(...parser.push(whole.subarray(offset, offset + 7)))
  }
  assert.equal(collected.length, 1)
  assert.equal(collected[0].pixels.length, 6 * 5 * 4)
})

test('半个帧头不会误判', () => {
  const parser = new FrameParser()
  const header = encodeHeader(2, 2)
  assert.deepEqual(parser.push(header.subarray(0, 5)), [])
  assert.equal(parser.header, null)
})

test('帧头魔数不对会明确报错', () => {
  const parser = new FrameParser()
  const broken = Buffer.alloc(HEADER_BYTES)
  broken.writeInt32LE(0x12345678, 0)
  assert.throws(() => parser.push(broken), /帧头不对/)
  assert.equal(parser.closed, true)
})

test('尺寸离谱的帧会被拒绝（防止巨额分配）', () => {
  const parser = new FrameParser({ maxPixels: 16 })
  const header = Buffer.alloc(HEADER_BYTES)
  header.writeInt32LE(FRAME_MAGIC, 0)
  header.writeInt32LE(1000, 4)
  header.writeInt32LE(1000, 8)
  assert.throws(() => parser.push(header), /尺寸不合理/)
})

test('长度不符的 encodeFrame 直接拒绝', () => {
  assert.throws(() => encodeFrame(4, 4, Buffer.alloc(10)), RangeError)
})

test('命令校验：换行会被压平，控制字符会被拒', () => {
  assert.deepEqual(checkCommand('exp 黑框眼镜 1\n').command, 'exp 黑框眼镜 1')
  assert.equal(checkCommand('').ok, false)
  assert.equal(checkCommand('a\u0000b').ok, false)
  assert.equal(checkCommand('x'.repeat(600)).ok, false)
})
