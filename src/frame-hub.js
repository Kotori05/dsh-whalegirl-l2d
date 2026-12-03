/**
 * 帧中枢：把渲染器产出的帧分发给 Electron 的帧流连接。
 *
 * 关键约束（任务书 §4.2）：**不允许在 60 FPS 下无限堆积帧**；消费者落后时优先
 * 丢过期帧、保留最新帧。这里的做法是「只保留最新一帧 + 消费者可写才投递」：
 * 没有队列，所以不可能堆积；慢消费者跳过中间帧，恢复时直接拿到当前最新帧。
 */
export class FrameHub {
  /** @param {{ log?: { debug: Function } }} [options] 依赖。 */
  constructor(options = {}) {
    this.log = options.log
    /** @type {{ width: number, height: number, pixels: Buffer, at: number } | null} */
    this.latest = null
    this.version = 0
    this.published = 0
    this.dropped = 0
    /** @type {Set<any>} */
    this.subscribers = new Set()
    this.paused = false
    this.startedAt = 0
    this.firstFrameAt = 0
    this.bytes = 0
  }

  /**
   * 收到一帧。
   * @param {{ width: number, height: number, pixels: Buffer }} frame 帧。
   */
  publish(frame) {
    this.published += 1
    this.bytes += frame.pixels.length
    if (!this.firstFrameAt) this.firstFrameAt = Date.now()
    if (!this.startedAt) this.startedAt = this.firstFrameAt
    this.latest = { ...frame, at: Date.now() }
    this.version += 1
    if (this.paused) return
    for (const sub of this.subscribers) {
      if (sub.blocked || !sub.active) continue
      const ok = this.deliver(sub, this.latest)
      if (!ok) sub.blocked = true
    }
  }

  /**
   * 投递一帧给一个订阅者。
   * @param {any} sub 订阅者。
   * @param {any} frame 帧。
   * @returns {boolean} 消费者是否还能继续接收。
   */
  deliver(sub, frame) {
    try {
      return sub.write(frame) !== false
    } catch {
      sub.active = false
      this.subscribers.delete(sub)
      return false
    }
  }

  /**
   * 挂一个订阅者。
   * @param {{ write: (frame: any) => boolean | void, onResume?: Function }} sink 消费者。
   * @returns {{ sub: any, unsubscribe: Function, resume: Function }} 句柄。
   */
  subscribe(sink) {
    const sub = { write: sink.write, active: true, blocked: false, sent: 0 }
    this.subscribers.add(sub)
    const self = this
    const handle = {
      sub,
      unsubscribe() {
        sub.active = false
        self.subscribers.delete(sub)
      },
      /**
       * 消费者 drain 之后调用：立刻补发最新一帧。
       */
      resume() {
        if (!sub.active) return
        sub.blocked = false
        if (self.latest && !self.paused) {
          if (!self.deliver(sub, self.latest)) sub.blocked = true
        }
      },
    }
    // 新订阅者立刻拿到当前帧（如果有）。
    if (this.latest && !this.paused) {
      if (!this.deliver(sub, this.latest)) sub.blocked = true
    }
    return handle
  }

  /**
   * 暂停/恢复投递（例如角色收起时）。
   * @param {boolean} paused 是否暂停。
   */
  setPaused(paused) {
    this.paused = !!paused
    if (!this.paused) {
      for (const sub of this.subscribers) {
        if (sub.blocked) sub.blocked = false
        if (this.latest && sub.active) this.deliver(sub, this.latest)
      }
    }
  }

  /** 清掉当前帧（渲染器重启、尺寸变化时）。 */
  clear() {
    this.latest = null
    this.firstFrameAt = 0
  }

  /**
   * 诊断数据。
   * @returns {Record<string, unknown>} 统计。
   */
  stats() {
    return {
      published: this.published,
      subscribers: this.subscribers.size,
      size: this.latest ? { width: this.latest.width, height: this.latest.height } : null,
      firstFrameAt: this.firstFrameAt || null,
      paused: this.paused,
      megabytes: Math.round(this.bytes / 1048576),
    }
  }
}
