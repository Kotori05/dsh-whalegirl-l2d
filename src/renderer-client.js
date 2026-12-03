/**
 * 渲染器客户端：拉起 `l2d-render.exe`，按 L2DF 收帧，按行发命令。
 *
 * 这是 `src/FishPet/Player.cs` 的等价实现，参数顺序、帧协议、就绪判据（前 20 帧）
 * 都照抄，唯一的区别是帧的去处：这里交给 FrameHub → Electron，而不是
 * WPF WriteableBitmap。
 *
 * 谁拥有渲染器：任务书 §2.2 推荐「.NET Runtime 管 l2d-render.exe」，但那份
 * 运行时是打过补丁的 headless 版本；为了让**没有 .NET 10 SDK、也没有 SDK/模型
 * 的机器**也能验证整条链路，Host 也保留了直接驱动渲染器的能力
 * （`rendererOwner: 'host'`）。两种模式喂给 Electron 的帧格式完全一样。
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync } from 'node:fs'
import { FrameParser, checkCommand } from './l2df.js'

/** 判定「出画面」需要的帧数，和 Player.cs 的 ReadyFrames 一致。 */
const READY_FRAMES = 20
/** 首帧等待上限，和 Player.cs 一致（45 秒）。 */
const FIRST_FRAME_TIMEOUT_MS = 45000

export class RendererClient extends EventEmitter {
  /**
   * @param {{ log: any, cacheDir: string, readyFrames?: number, spawnImpl?: Function }} options 依赖。
   */
  constructor(options) {
    super()
    this.log = options.log
    this.cacheDir = options.cacheDir
    this.readyFrames = options.readyFrames ?? READY_FRAMES
    // 允许注入 spawn：单测里用假进程（本沙箱禁止带管道的 spawn），生产用真的。
    this.spawnImpl = options.spawnImpl ?? spawn
    this.parser = new FrameParser()
    this.process = null
    this.stderrRing = []
    this.frames = 0
    this.ready = false
    this.stopping = false
    this.startedAt = 0
    this.firstFrameAt = 0
    this.exited = false
    this.firstFrameTimer = null
    this.spec = null
  }

  /**
   * 启动渲染器。
   * @param {{ exe: string, model: string, width: number, height: number, fps: number, texScale?: number, shape?: string }} spec 启动参数。
   * @returns {{ ok: boolean, reason?: string }} 是否成功拉起。
   */
  start(spec) {
    if (this.process) return { ok: false, reason: '渲染器已经在跑' }
    if (!existsSync(spec.exe)) return { ok: false, reason: `找不到渲染器：${spec.exe}` }
    if (!spec.model || !existsSync(spec.model)) return { ok: false, reason: `找不到模型：${spec.model ?? '(未配置)'}` }

    mkdirSync(this.cacheDir, { recursive: true })
    const texScale = spec.texScale ?? 0.5
    const args = [
      '--model', spec.model,
      '--width', String(spec.width),
      '--height', String(spec.height),
      '--texscale', String(texScale),
      '--masksize', String(Math.round(4096 * texScale)),
      '--cache', this.cacheDir,
      '--pipe',
      '--fps', String(spec.fps),
    ]

    this.spec = spec
    this.parser.reset()
    this.frames = 0
    this.ready = false
    this.stopping = false
    this.exited = false
    this.startedAt = Date.now()
    this.firstFrameAt = 0

    let child
    try {
      child = this.spawnImpl(spec.exe, args, {
        windowsHide: true,
        detached: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      return { ok: false, reason: `渲染器起不来：${error.message}` }
    }
    this.process = child

    child.stdout.on('data', (chunk) => {
      let frames
      try {
        frames = this.parser.push(chunk)
      } catch (error) {
        this.log.error('渲染帧解析失败', error.message)
        this.emit('fault', error.message)
        this.stop('protocol')
        return
      }
      for (const frame of frames) {
        if (!this.firstFrameAt) {
          this.firstFrameAt = Date.now()
          if (this.firstFrameTimer) {
            clearTimeout(this.firstFrameTimer)
            this.firstFrameTimer = null
          }
          this.emit('first-frame', { width: frame.width, height: frame.height })
        }
        this.frames += 1
        this.emit('frame', frame)
        if (!this.ready && this.frames >= this.readyFrames) {
          this.ready = true
          this.emit('ready', { frames: this.frames })
        }
      }
    })

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (!text) return
      this.stderrRing.push(text)
      if (this.stderrRing.length > 6) this.stderrRing.shift()
      this.log.debug('renderer stderr', text)
    })

    child.on('error', (error) => {
      this.log.error('渲染器进程出错', error.message)
      this.emit('fault', error.message)
    })

    child.on('exit', (code, signal) => {
      this.exited = true
      this.process = null
      if (this.firstFrameTimer) {
        clearTimeout(this.firstFrameTimer)
        this.firstFrameTimer = null
      }
      const detail = this.stderrRing.join(' ')
      this.emit('exit', { code, signal, stopping: this.stopping, detail })
    })

    this.firstFrameTimer = setTimeout(() => {
      this.firstFrameTimer = null
      if (this.frames === 0) {
        const detail = this.stderrRing.join(' ')
        this.log.error('渲染器 45 秒没有出画面', detail)
        this.emit('fault', `渲染程序一直没有出画面${detail ? '：' + detail : ''}`)
      }
    }, FIRST_FRAME_TIMEOUT_MS)
    this.firstFrameTimer.unref?.()

    this.log.info('渲染器已启动', { exe: spec.exe, width: spec.width, height: spec.height, fps: spec.fps })
    return { ok: true }
  }

  /**
   * 发一条命令（自动校验、自动忽略进程已退出的情况）。
   * @param {string} command 命令文本。
   * @returns {boolean} 是否写进去了。
   */
  send(command) {
    const checked = checkCommand(command)
    if (!checked.ok) {
      this.log.warn('命令被拒', checked.reason, command)
      return false
    }
    const child = this.process
    if (!child || !child.stdin || child.stdin.destroyed) return false
    try {
      child.stdin.write(checked.command + '\n')
      return true
    } catch (error) {
      this.log.warn('命令写不进渲染器', error.message)
      return false
    }
  }

  /** 一次性发多条。 */
  sendAll(commands) {
    let ok = 0
    for (const command of commands ?? []) if (this.send(command)) ok += 1
    return ok
  }

  /**
   * 改变画面尺寸（渲染器支持 resize 命令）。
   * @param {number} width 宽。
   * @param {number} height 高。
   */
  resize(width, height) {
    return this.send(`resize ${Math.round(width)} ${Math.round(height)}`)
  }

  /**
   * 停下渲染器：先 quit，超时再杀。
   * @param {string} [reason] 原因（写日志用）。
   * @returns {Promise<void>} 结束。
   */
  async stop(reason = 'host') {
    const child = this.process
    if (!child) return
    this.stopping = true
    this.log.info('停渲染器', reason)
    this.send('quit')
    const exited = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 3000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    if (!exited && this.process === child) {
      this.log.warn('渲染器没按时退出，强杀')
      try {
        child.kill()
      } catch { /* ignore */ }
    }
  }

  /**
   * 诊断数据。
   * @returns {Record<string, unknown>} 统计。
   */
  stats() {
    return {
      running: !!this.process,
      ready: this.ready,
      frames: this.frames,
      size: this.spec ? { width: this.spec.width, height: this.spec.height } : null,
      firstFrameMs: this.firstFrameAt && this.startedAt ? this.firstFrameAt - this.startedAt : null,
      stderr: this.stderrRing.slice(),
    }
  }
}
