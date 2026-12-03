/**
 * L2DF 帧协议（与 `renderer/main.cpp`、`src/FishPet/Player.cs` 完全一致）。
 *
 * 帧 = 16 字节头 + 像素：
 *   offset 0  int32 LE  magic = 0x4644324C（ASCII "L2DF"）
 *   offset 4  int32 LE  width
 *   offset 8  int32 LE  height
 *   offset 12 int32 LE  保留（0）
 *   紧随其后  width * height * 4 字节，**预乘 Alpha 的 BGRA**。
 *
 * 命令 = 一行一条 UTF-8，写到渲染进程 stdin（exp / motion / set / live /
 * clear / clearall / mouth / anim / animloop / animstop / alive / anchor /
 * settle / look / lookrate / sway / view / bg / alpha / fps / pause / resize /
 * quit）。
 */

/** 帧头魔数（小端读出来的 int32）。 */
export const FRAME_MAGIC = 0x4644324c
/** 帧头字节数。 */
export const HEADER_BYTES = 16
/** 一帧最多允许多少像素，防止坏头导致巨额分配（8192×8192）。 */
export const MAX_PIXELS = 8192 * 8192

/** 渲染器认的命令名（用于校验，不用于限制——新命令仍然放行）。 */
export const COMMANDS = Object.freeze([
  'exp', 'motion', 'set', 'live', 'clear', 'clearall', 'mouth', 'anim', 'animloop',
  'animstop', 'alive', 'anchor', 'settle', 'look', 'lookrate', 'sway', 'view', 'bg',
  'alpha', 'fps', 'pause', 'resize', 'quit',
])

/**
 * 编码一个 16 字节帧头。
 * @param {number} width 宽。
 * @param {number} height 高。
 * @returns {Buffer} 帧头。
 */
export function encodeHeader(width, height) {
  const header = Buffer.allocUnsafe(HEADER_BYTES)
  header.writeInt32LE(FRAME_MAGIC, 0)
  header.writeInt32LE(width, 4)
  header.writeInt32LE(height, 8)
  header.writeInt32LE(0, 12)
  return header
}

/**
 * 编码一整帧（头 + 像素），用于测试夹具和帧流输出。
 * @param {number} width 宽。
 * @param {number} height 高。
 * @param {Buffer | Uint8Array} pixels BGRA 预乘像素。
 * @returns {Buffer} 完整帧。
 */
export function encodeFrame(width, height, pixels) {
  const expected = width * height * 4
  if (pixels.length !== expected) {
    throw new RangeError(`帧数据长度不对：期望 ${expected}，实际 ${pixels.length}`)
  }
  return Buffer.concat([encodeHeader(width, height), Buffer.from(pixels)])
}

/**
 * 流式解析器：喂多少字节都行，凑够一帧就吐一帧。
 *
 * 不做「整帧复制」以外的任何转换：预乘 BGRA 原样交给消费者，避免在
 * 60 FPS 下多几千万次乘除法。
 */
export class FrameParser {
  /** @param {{ maxPixels?: number }} [options] 限制。 */
  constructor(options = {}) {
    this.maxPixels = options.maxPixels ?? MAX_PIXELS
    /** @type {Buffer[]} */
    this.chunks = []
    this.size = 0
    /** @type {{ width: number, height: number } | null} */
    this.header = null
    this.closed = false
    this.frames = 0
    this.bytes = 0
  }

  /**
   * 喂一段字节。
   * @param {Buffer | Uint8Array} chunk 字节。
   * @returns {{ width: number, height: number, pixels: Buffer }[]} 这一批解析出的完整帧。
   */
  push(chunk) {
    if (this.closed) return []
    if (chunk.length) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      this.size += chunk.length
      this.bytes += chunk.length
    }
    const frames = []
    for (;;) {
      if (!this.header) {
        if (this.size < HEADER_BYTES) break
        const head = this.take(HEADER_BYTES)
        const magic = head.readInt32LE(0)
        if (magic !== FRAME_MAGIC) {
          this.closed = true
          throw new Error(`渲染帧头不对：0x${magic.toString(16)}（期望 L2DF）`)
        }
        const width = head.readInt32LE(4)
        const height = head.readInt32LE(8)
        if (width <= 0 || height <= 0 || width * height > this.maxPixels) {
          this.closed = true
          throw new Error(`渲染帧尺寸不合理：${width}×${height}`)
        }
        this.header = { width, height }
      }
      const need = this.header.width * this.header.height * 4
      if (this.size < need) break
      const pixels = this.take(need)
      frames.push({ width: this.header.width, height: this.header.height, pixels })
      this.header = null
      this.frames += 1
    }
    return frames
  }

  /**
   * 从队头精确取出 n 字节（内部只复制必要的部分）。
   * @param {number} n 字节数。
   * @returns {Buffer} 取出的字节。
   */
  take(n) {
    if (n === 0) return Buffer.alloc(0)
    const first = this.chunks[0]
    if (first && first.length === n) {
      this.chunks.shift()
      this.size -= n
      return first
    }
    if (first && first.length > n) {
      const head = first.subarray(0, n)
      this.chunks[0] = first.subarray(n)
      this.size -= n
      return head
    }
    const out = Buffer.allocUnsafe(n)
    let filled = 0
    while (filled < n) {
      const chunk = this.chunks[0]
      const need = n - filled
      if (chunk.length <= need) {
        chunk.copy(out, filled)
        filled += chunk.length
        this.chunks.shift()
      } else {
        chunk.copy(out, filled, 0, need)
        this.chunks[0] = chunk.subarray(need)
        filled = n
      }
    }
    this.size -= n
    return out
  }

  /** 清空缓冲（渲染器重启时用）。 */
  reset() {
    this.chunks = []
    this.size = 0
    this.header = null
    this.closed = false
  }
}

/**
 * 校验一条渲染器命令：单行、无控制字符、长度合理。
 * @param {string} command 命令。
 * @returns {{ ok: true, command: string } | { ok: false, reason: string }} 结果。
 */
export function checkCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return { ok: false, reason: '空命令' }
  const line = command.replace(/[\r\n]+/g, ' ').trim()
  if (line.length > 512) return { ok: false, reason: '命令太长' }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(line)) return { ok: false, reason: '命令里有控制字符' }
  return { ok: true, command: line }
}
