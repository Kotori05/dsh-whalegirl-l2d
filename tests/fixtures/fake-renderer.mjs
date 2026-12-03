#!/usr/bin/env node
/**
 * 测试用的「假渲染器」：按 `renderer/main.cpp` 的**真实协议**说话。
 *
 *   - 命令行：--model --width --height --texscale --masksize --cache --pipe --fps
 *   - stdout：16 字节 L2DF 头 + width*height*4 预乘 BGRA
 *   - stdin：一行一条命令；收到 quit 就退出
 *   - stderr：可以故意打一行，测试错误透传
 *
 * 用它来验证 RendererClient / 帧桥 / Electron 页面解析的都是同一套字节，
 * 不需要 Live2D SDK、模型或 .NET。
 */
import { appendFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
/** 取命令行参数。 */
function option(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback
}

const width = Number(option('--width', '64'))
const height = Number(option('--height', '64'))
const fps = Number(option('--fps', '30'))
const frames = Number(option('--frames', process.env.FAKE_RENDERER_FRAMES || '24'))
const logFile = process.env.FAKE_RENDERER_LOG || ''
const outFile = process.env.FAKE_RENDERER_OUT || ''
const exitAfterFrames = process.env.FAKE_RENDERER_EXIT === '1'
const failFirst = process.env.FAKE_RENDERER_FAIL === '1'

if (failFirst) {
  process.stderr.write('假渲染器：故意失败\n')
  process.exit(3)
}

if (logFile) {
  try {
    writeFileSync(logFile, JSON.stringify({ argv: args, width, height, fps }) + '\n')
  } catch { /* ignore */ }
}

/** 编一个可辨认的帧：左上角不透明，其余按位置渐变，Alpha 有软边。 */
function makeFrame(index) {
  const buffer = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      const edge = Math.min(x, y, width - 1 - x, height - 1 - y)
      const alpha = edge < 2 ? 0 : 200 + (index % 40)
      // 预乘：颜色分量先乘 alpha
      const base = Math.round(((x / width) * 180 + 40) * (alpha / 255))
      buffer[offset] = Math.min(255, base) // B
      buffer[offset + 1] = Math.min(255, Math.round(base * 0.8)) // G
      buffer[offset + 2] = Math.min(255, Math.round(base * 0.6)) // R
      buffer[offset + 3] = alpha // A
    }
  }
  return buffer
}

/** 写一帧。 */
function writeFrame(index) {
  const header = Buffer.alloc(16)
  header.writeInt32LE(0x4644324c, 0)
  header.writeInt32LE(width, 4)
  header.writeInt32LE(height, 8)
  header.writeInt32LE(0, 12)
  const payload = Buffer.concat([header, makeFrame(index)])
  if (outFile) {
    // 没有管道可用时（受限环境）：把帧写进文件，测试再按协议解析
    appendFileSync(outFile, payload)
    return
  }
  process.stdout.write(payload)
}

let sent = 0
const interval = Math.max(5, Math.round(1000 / Math.max(1, fps)))
if (outFile) {
  // 写文件模式不需要节流
  while (sent < frames) {
    writeFrame(sent)
    sent += 1
  }
  if (exitAfterFrames) process.exit(0)
} else {
  const timer = setInterval(() => {
    writeFrame(sent)
    sent += 1
    if (sent >= frames) {
      clearInterval(timer)
      // 出完画面就待命，等 quit
      if (exitAfterFrames) process.exit(0)
    }
  }, interval)
}

let pending = ''
process.stdin.on('data', (chunk) => {
  pending += chunk.toString('utf8')
  let index
  while ((index = pending.indexOf('\n')) >= 0) {
    const line = pending.slice(0, index).trim()
    pending = pending.slice(index + 1)
    if (!line) continue
    if (logFile) {
      try {
        writeFileSync(logFile, `cmd ${line}\n`, { flag: 'a' })
      } catch { /* ignore */ }
    }
    if (line === 'quit') {
      clearInterval(timer)
      process.exit(0)
    }
  }
})

process.stdin.on('end', () => {
  clearInterval(timer)
  process.exit(0)
})
