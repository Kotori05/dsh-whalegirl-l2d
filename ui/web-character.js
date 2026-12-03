/**
 * Web 模式的角色显示：**纯 Canvas 2D 的程序化矢量角色，不需要任何 exe、模型或 SDK**。
 *
 * 这不是 Live2D 的替代品，而是「没有原生运行时也要有个能动的角色」的兜底：
 * 会呼吸、眨眼、说话时嘴动、按心情换表情，也能戴上眼镜/钢盆、长裙/收起尾巴。
 * 命中判定用它自己的形状（头+身体椭圆），和原生模式的逐像素 Alpha 命中在
 * 体验上对齐。
 */
(() => {
  'use strict'

  /** 调色板：青蓝为主的鲸鱼娘配色（自己画的，不涉及任何素材许可）。 */
  const PALETTE = {
    hair: '#3f8fd0',
    hairDark: '#2a6ea8',
    hairLight: '#7fc4ee',
    skin: '#ffe3d2',
    skinShade: '#f2c3ac',
    eye: '#20384f',
    eyeLight: '#5fa8dd',
    mouth: '#c4586a',
    dress: '#274a72',
    dressLight: '#3a6b9e',
    blush: 'rgba(255,138,150,0.55)',
    metal: '#b9c6d4',
    metalDark: '#7d8b9c',
    glass: 'rgba(160,210,240,0.28)',
  }

  /** 心情 → 表情参数。 */
  const MOODS = {
    idle: { brow: 0, eyeOpen: 1, mouth: 0.15, cheek: 0, tilt: 0 },
    happy: { brow: -0.15, eyeOpen: 0.55, mouth: 0.55, cheek: 0.5, tilt: -0.03 },
    think: { brow: 0.3, eyeOpen: 0.8, mouth: 0.1, cheek: 0, tilt: 0.05 },
    sad: { brow: 0.55, eyeOpen: 0.7, mouth: -0.35, cheek: 0.15, tilt: 0.09 },
    sleepy: { brow: 0.1, eyeOpen: 0.12, mouth: 0.05, cheek: 0.2, tilt: 0.12 },
    angry: { brow: -0.85, eyeOpen: 0.62, mouth: -0.25, cheek: 0.35, tilt: 0 },
    serious: { brow: -0.55, eyeOpen: 0.82, mouth: 0.03, cheek: 0, tilt: 0 },
    shy: { brow: 0.15, eyeOpen: 0.65, mouth: 0.18, cheek: 0.85, tilt: 0.08 },
    surprised: { brow: 0.65, eyeOpen: 1.2, mouth: 0.6, cheek: 0.15, tilt: -0.04 },
    smug: { brow: -0.4, eyeOpen: 0.48, mouth: 0.28, cheek: 0.25, tilt: 0.04 },
  }

  const motionPoses = {
    nod: (pulse, _sway, strength) => ({ headY: pulse * 0.28, headAngle: pulse * 0.1, gazeY: pulse * 0.35, strength }),
    shake: (_pulse, sway, strength, direction) => ({ headX: direction * sway * 0.25, headAngle: direction * sway * 0.2, gazeX: direction * sway * 0.7, strength }),
    tilt: (pulse, _sway, strength, direction) => ({ headAngle: direction * pulse * 0.35, headX: direction * pulse * 0.12, strength }),
    turn: (pulse, _sway, strength, direction) => ({ gazeX: direction * pulse * 0.55, headX: direction * pulse * 0.24, strength }),
    'head-up': (pulse, _sway, strength) => ({ headY: -pulse * 0.2, gazeY: -pulse * 0.4, strength }),
    'head-down': (pulse, _sway, strength) => ({ headY: pulse * 0.2, gazeY: pulse * 0.4, strength }),
    look: (pulse, _sway, strength, direction) => ({ gazeX: direction * pulse, headX: direction * pulse * 0.12, strength }),
    glance: (pulse, sway, strength, direction) => motionPoses.look(pulse, sway, strength, direction),
    'glance-up': (pulse, _sway, strength) => ({ gazeY: -pulse, headY: -pulse * 0.08, strength }),
    'glance-down': (pulse, _sway, strength) => ({ gazeY: pulse, headY: pulse * 0.12, strength }),
    blink: (pulse, _sway, strength) => ({ close: Math.min(1, pulse * 1.55), strength }),
    wink: (pulse, _sway, strength, direction) => ({ close: Math.min(1, pulse * 1.55), wink: direction, strength }),
    'raise-brow': (pulse, _sway, strength) => ({ browLift: pulse, strength }),
    bow: (pulse, _sway, strength) => ({ bodyDrop: pulse * 0.4, headY: pulse * 0.57, headAngle: pulse * 0.12, gazeY: pulse * 0.65, strength }),
    sway: (_pulse, sway, strength, direction) => ({ bodyAngle: direction * sway * 0.19, strength }),
    sleep: (pulse, _sway, strength, direction) => ({ bodyDrop: pulse * 0.32, bodyAngle: direction * pulse * 0.24, close: Math.min(1, pulse * 1.4), strength }),
    lean: (pulse, _sway, strength, direction) => ({ bodyAngle: direction * pulse * 0.23, strength }),
    'lean-in': (pulse, _sway, strength) => ({ bodyDrop: pulse * 0.13, headY: pulse * 0.16, bodyAngle: pulse * 0.12, strength }),
    'lean-back': (pulse, _sway, strength) => ({ headY: -pulse * 0.1, bodyAngle: -pulse * 0.18, strength }),
    'hand-to-chest': (pulse, _sway, strength) => ({ handRaise: pulse * 0.75, handIn: pulse * 0.35, strength }),
    'finger-up': (pulse, _sway, strength) => ({ handRaise: pulse * 1.45, strength }),
    grass: (pulse, _sway, strength) => ({ handRaise: pulse * 0.86, handIn: pulse * 0.22, strength }),
    recoil: (pulse, _sway, strength, direction) => ({ bodyAngle: -direction * pulse * 0.28, headY: -pulse * 0.16, strength }),
    sigh: (pulse, _sway, strength) => ({ bodyDrop: pulse * 0.14, headY: pulse * 0.14, close: pulse * 0.4, mouth: pulse * 0.45, strength }),
    startle: (pulse, _sway, strength) => ({ bodyDrop: -pulse * 0.34, headY: -pulse * 0.2, close: -pulse * 0.45, mouth: pulse * 0.55, strength }),
    scan: (_pulse, sway, strength, direction) => ({ gazeX: direction * sway, headX: direction * sway * 0.16, strength }),
    dance: (pulse, sway, strength, direction) => ({ bodyAngle: direction * sway * 0.23, bodyDrop: -pulse * Math.abs(sway) * 0.36, strength }),
    yawn: (pulse, _sway, strength) => ({ headY: -pulse * 0.12, close: pulse * 0.65, mouth: pulse * 0.95, strength }),
  }

  const heldMotions = new Set(['tilt', 'turn', 'head-up', 'head-down', 'look', 'glance', 'glance-up', 'glance-down',
    'lean', 'lean-in', 'lean-back', 'sleep', 'hand-to-chest', 'finger-up', 'grass'])

  function gesturePose(gesture, now) {
    const progress = Math.max(0, (now - gesture.start) / gesture.duration)
    if (!gesture.held && progress >= 1) return null
    const pulse = gesture.held ? Math.sin(Math.min(1, progress * 2) * Math.PI / 2) : Math.sin(progress * Math.PI)
    const sway = Math.sin(progress * 4 * Math.PI) * pulse
    return motionPoses[gesture.motion](pulse, sway, gesture.strength, gesture.direction)
  }

  function currentPose(gestures, now) {
    const result = {}
    for (const [key, gesture] of gestures) {
      const pose = gesturePose(gesture, now)
      if (!pose) {
        gestures.delete(key)
        continue
      }
      for (const [property, value] of Object.entries(pose)) {
        if (property === 'wink') result.wink = value
        else if (property !== 'strength') result[property] = (result[property] ?? 0) + value * pose.strength
      }
    }
    return result
  }

  /**
   * 建一个角色渲染器。
   * @param {HTMLCanvasElement} canvas 画布。
   * @param {{ onFrame?: Function }} [options] 选项。
   * @returns {any} 控制器。
   */
  function createWebCharacter(canvas, options = {}) {
    const ctx = canvas.getContext('2d')
    const state = {
      mood: 'idle',
      moodUntil: 0,
      gestures: new Map(),
      actionMoods: new Map(),
      outfit: new Set(),
      shape: 'small',
      scale: 1,
      hidden: false,
      sayingUntil: 0,
      blinkAt: 0,
      blinkUntil: 0,
      startedAt: performance.now(),
      width: 0,
      height: 0,
      dpr: 1,
      running: true,
    }

    /** 尺寸自适应（按窗口像素，保证清晰）。 */
    function resize() {
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const width = Math.max(1, canvas.clientWidth)
      const height = Math.max(1, canvas.clientHeight)
      if (state.width === width && state.height === height && state.dpr === dpr) return
      state.width = width
      state.height = height
      state.dpr = dpr
      canvas.width = Math.floor(width * dpr)
      canvas.height = Math.floor(height * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    /** 角色几何：以窗口底部为中轴，按体型缩放。 */
    function geometry(now) {
      const t = (now - state.startedAt) / 1000
      const breathe = 1 + Math.sin(t * 1.6) * 0.012
      const sway = Math.sin(t * 0.7) * 0.012
      const shapeZoom = state.shape === 'full' ? 0.92 : state.shape === 'chibi' ? 1.12 : 1
      const zoom = shapeZoom * state.scale
      // 留出上下边距：角色整体（头 + 身体）要完整落在视口里
      const base = Math.min(state.width * 0.46, state.height * 0.56) * zoom
      const cx = state.width / 2
      const bottom = state.height * 0.96
      const bodyH = base * 0.62 * breathe
      const bodyW = base * 0.5
      const headR = base * 0.3
      const headCy = bottom - bodyH - headR * 0.35
      return { t, cx, bottom, bodyH, bodyW, headR, headCy, sway, zoom }
    }

    /** 画一个圆角椭圆（简化的身体）。 */
    function ellipse(x, y, rx, ry, rotation = 0) {
      ctx.beginPath()
      ctx.ellipse(x, y, rx, ry, rotation, 0, Math.PI * 2)
    }

    /** 画角色主体。 */
    function draw(now) {
      resize()
      const g = geometry(now)
      if (state.moodUntil && now > state.moodUntil) state.mood = 'idle'
      let mood = state.mood
      for (const [key, cue] of state.actionMoods) {
        if (now < cue.until) mood = cue.mood
        else state.actionMoods.delete(key)
      }
      const face = MOODS[mood] ?? MOODS.idle
      const talking = now < state.sayingUntil
      const blink = now < state.blinkUntil
      const pose = currentPose(state.gestures, now)
      const deform = (property) => Math.max(-1.4, Math.min(1.4, pose[property] ?? 0))
      const bodyY = deform('bodyDrop') * g.headR
      const bodyAngle = g.sway + face.tilt + deform('bodyAngle')
      const headX = deform('headX') * g.headR
      const headMovementY = deform('headY') * g.headR
      const headAngle = deform('headAngle')
      ctx.clearRect(0, 0, state.width, state.height)
      if (state.hidden) return

      ctx.save()
      ctx.translate(g.cx, g.bottom + bodyY)
      ctx.rotate(bodyAngle)
      ctx.translate(-g.cx, -g.bottom)

      // —— 尾巴（在身体后面） ——
      if (!state.outfit.has('收起尾巴')) {
        ctx.fillStyle = PALETTE.hairDark
        ctx.beginPath()
        ctx.moveTo(g.cx + g.bodyW * 0.55, g.bottom - g.bodyH * 0.45)
        ctx.quadraticCurveTo(
          g.cx + g.bodyW * (1.25 + Math.sin(g.t * 1.2) * 0.08),
          g.bottom - g.bodyH * 0.35,
          g.cx + g.bodyW * 0.62,
          g.bottom - g.bodyH * 0.12,
        )
        ctx.quadraticCurveTo(g.cx + g.bodyW * 0.5, g.bottom - g.bodyH * 0.3, g.cx + g.bodyW * 0.45, g.bottom - g.bodyH * 0.42)
        ctx.closePath()
        ctx.fill()
      }

      // —— 身体 ——
      const dress = state.outfit.has('长裙') || state.outfit.has('胸口衣服') ? PALETTE.dressLight : PALETTE.dress
      const bodyGradient = ctx.createLinearGradient(0, g.bottom - g.bodyH, 0, g.bottom)
      bodyGradient.addColorStop(0, dress)
      bodyGradient.addColorStop(1, PALETTE.dressLight)
      ctx.fillStyle = bodyGradient
      ellipse(g.cx, g.bottom - g.bodyH * 0.52, g.bodyW * 0.5, g.bodyH * 0.5)
      ctx.fill()

      // 裙摆
      ctx.fillStyle = dress
      ctx.beginPath()
      ctx.moveTo(g.cx - g.bodyW * 0.5, g.bottom - g.bodyH * 0.4)
      ctx.quadraticCurveTo(g.cx, g.bottom + g.bodyH * 0.02, g.cx + g.bodyW * 0.5, g.bottom - g.bodyH * 0.4)
      ctx.lineTo(g.cx + g.bodyW * 0.36, g.bottom - g.bodyH * 0.18)
      ctx.quadraticCurveTo(g.cx, g.bottom - g.bodyH * 0.06, g.cx - g.bodyW * 0.36, g.bottom - g.bodyH * 0.18)
      ctx.closePath()
      ctx.fill()

      // —— 手（鳍） ——
      ctx.fillStyle = PALETTE.skinShade
      const moodRaise = mood === 'think' ? 0.6 : mood === 'happy' ? 0.25 : 0
      const handRaise = Math.max(moodRaise, deform('handRaise'))
      ellipse(g.cx - g.bodyW * (0.52 - deform('handIn')), g.bottom - g.bodyH * (0.5 + handRaise * 0.3), g.bodyW * 0.1, g.bodyH * 0.16, -0.3)
      ctx.fill()
      ellipse(g.cx + g.bodyW * 0.52, g.bottom - g.bodyH * 0.46, g.bodyW * 0.1, g.bodyH * 0.16, 0.3)
      ctx.fill()

      // —— 头 ——
      const headY = g.headCy
      ctx.save()
      ctx.translate(g.cx + headX, headY + headMovementY)
      ctx.rotate(headAngle)
      ctx.translate(-g.cx, -headY)
      ctx.fillStyle = PALETTE.skin
      ellipse(g.cx, headY, g.headR, g.headR * 1.02)
      ctx.fill()

      // 刘海
      ctx.fillStyle = PALETTE.hair
      ctx.beginPath()
      ctx.ellipse(g.cx, headY - g.headR * 0.28, g.headR * 1.02, g.headR * 0.78, 0, Math.PI, Math.PI * 2)
      ctx.fill()
      // 两侧长发
      ctx.beginPath()
      ctx.ellipse(g.cx - g.headR * 0.92, headY + g.headR * 0.25, g.headR * 0.3, g.headR * 0.95, 0.12, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.ellipse(g.cx + g.headR * 0.92, headY + g.headR * 0.25, g.headR * 0.3, g.headR * 0.95, -0.12, 0, Math.PI * 2)
      ctx.fill()
      // 呆毛
      ctx.strokeStyle = PALETTE.hairLight
      ctx.lineWidth = Math.max(1.5, g.headR * 0.07)
      ctx.beginPath()
      ctx.moveTo(g.cx + g.headR * 0.1, headY - g.headR * 0.95)
      ctx.quadraticCurveTo(
        g.cx + g.headR * 0.35,
        headY - g.headR * (1.25 + Math.sin(g.t * 2.4) * 0.06),
        g.cx + g.headR * 0.5,
        headY - g.headR * 1.02,
      )
      ctx.stroke()

      // —— 脸 ——
      const eyeY = headY + g.headR * 0.12
      const eyeDx = g.headR * 0.38
      const eyeR = g.headR * 0.19
      const gazeX = deform('gazeX') * eyeR * 0.32
      const gazeY = deform('gazeY') * eyeR * 0.28
      const browLift = deform('browLift') * eyeR * 0.5
      for (const dir of [-1, 1]) {
        const ex = g.cx + dir * eyeDx
        const closure = !pose?.wink || pose.wink === dir ? deform('close') : 0
        const open = blink ? 0.08 : Math.min(1.3, Math.max(0.08, face.eyeOpen * (1 - closure)))
        if (open > 0.25) {
          ctx.fillStyle = '#ffffff'
          ellipse(ex, eyeY, eyeR, eyeR * (0.55 + open * 0.45))
          ctx.fill()
          ctx.fillStyle = PALETTE.eye
          ellipse(ex + gazeX, eyeY + gazeY + eyeR * 0.05, eyeR * 0.65, eyeR * (0.24 + open * 0.37))
          ctx.fill()
          ctx.fillStyle = PALETTE.eyeLight
          ellipse(ex + gazeX - eyeR * 0.2, eyeY + gazeY - eyeR * 0.12, eyeR * 0.26, eyeR * 0.26)
          ctx.fill()
          ctx.fillStyle = '#ffffff'
          ellipse(ex + gazeX + eyeR * 0.18, eyeY + gazeY + eyeR * 0.1, eyeR * 0.12, eyeR * 0.12)
          ctx.fill()
        } else {
          ctx.strokeStyle = PALETTE.eye
          ctx.lineWidth = Math.max(1.5, eyeR * 0.16)
          ctx.beginPath()
          ctx.moveTo(ex - eyeR * 0.8, eyeY)
          ctx.quadraticCurveTo(ex, eyeY + eyeR * 0.3, ex + eyeR * 0.8, eyeY)
          ctx.stroke()
        }
        // 眉毛
        if (Math.abs(face.brow) > 0.02 || browLift > 0.02) {
          ctx.strokeStyle = PALETTE.hairDark
          ctx.lineWidth = Math.max(1.5, eyeR * 0.18)
          ctx.beginPath()
          ctx.moveTo(ex - eyeR * 0.7, eyeY - eyeR * (1.1 - face.brow * 0.4) - browLift)
          ctx.lineTo(ex + eyeR * 0.7, eyeY - eyeR * (1.1 + face.brow * 0.5) - browLift)
          ctx.stroke()
        }
      }

      // 嘴（说话时开合）
      const speechMouth = talking ? 0.45 + Math.abs(Math.sin(g.t * 11)) * 0.55 : face.mouth
      const mouthOpen = pose?.mouth ? Math.max(speechMouth, deform('mouth')) : speechMouth
      const mouthY = eyeY + g.headR * 0.52
      ctx.strokeStyle = PALETTE.mouth
      ctx.fillStyle = PALETTE.mouth
      ctx.lineWidth = Math.max(1.5, g.headR * 0.06)
      if (mouthOpen > 0.32) {
        ellipse(g.cx, mouthY + mouthOpen * g.headR * 0.06, g.headR * 0.11, g.headR * 0.09 * (0.4 + mouthOpen))
        ctx.fill()
      } else if (mouthOpen < -0.1) {
        ctx.beginPath()
        ctx.moveTo(g.cx - g.headR * 0.12, mouthY + g.headR * 0.06)
        ctx.quadraticCurveTo(g.cx, mouthY - g.headR * 0.04, g.cx + g.headR * 0.12, mouthY + g.headR * 0.06)
        ctx.stroke()
      } else {
        ctx.beginPath()
        ctx.moveTo(g.cx - g.headR * 0.1, mouthY)
        ctx.quadraticCurveTo(g.cx, mouthY + g.headR * 0.06, g.cx + g.headR * 0.1, mouthY)
        ctx.stroke()
      }

      // 腮红
      const cheek = Math.max(face.cheek, state.lastStrokeAt && now - state.lastStrokeAt < 3000 ? 1 : 0)
      if (cheek > 0.05) {
        ctx.fillStyle = PALETTE.blush
        for (const dir of [-1, 1]) {
          ellipse(g.cx + dir * g.headR * 0.58, eyeY + g.headR * 0.34, g.headR * 0.16, g.headR * 0.1)
          ctx.fill()
        }
      }

      // —— 配饰 ——
      if (state.outfit.has('黑框眼镜')) {
        ctx.strokeStyle = '#26313d'
        ctx.lineWidth = Math.max(1.5, g.headR * 0.06)
        for (const dir of [-1, 1]) {
          ctx.beginPath()
          ctx.ellipse(g.cx + dir * eyeDx, eyeY, eyeR * 1.25, eyeR * 1.1, 0, 0, Math.PI * 2)
          ctx.stroke()
        }
        ctx.beginPath()
        ctx.moveTo(g.cx - eyeDx + eyeR * 1.2, eyeY)
        ctx.lineTo(g.cx + eyeDx - eyeR * 1.2, eyeY)
        ctx.stroke()
      }
      if (state.outfit.has('单片眼镜')) {
        ctx.strokeStyle = '#c8a95a'
        ctx.lineWidth = Math.max(1.5, g.headR * 0.05)
        ctx.beginPath()
        ctx.ellipse(g.cx + eyeDx, eyeY, eyeR * 1.3, eyeR * 1.15, 0, 0, Math.PI * 2)
        ctx.stroke()
        ctx.fillStyle = PALETTE.glass
        ctx.fill()
      }
      if (state.outfit.has('钢盆')) {
        ctx.fillStyle = PALETTE.metal
        ctx.beginPath()
        ctx.ellipse(g.cx, headY - g.headR * 0.92, g.headR * 0.95, g.headR * 0.36, 0, Math.PI, Math.PI * 2)
        ctx.fill()
        ctx.strokeStyle = PALETTE.metalDark
        ctx.lineWidth = Math.max(1.5, g.headR * 0.05)
        ctx.stroke()
      }
      if (state.outfit.has('兔牙') && mouthOpen > 0.3) {
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(g.cx - g.headR * 0.045, mouthY - g.headR * 0.02, g.headR * 0.09, g.headR * 0.12)
      }

      ctx.restore()
      ctx.restore()

      // 记录命中用的形状（头 + 身体两个椭圆）及本帧姿态。
      state.hit = {
        pivot: { x: g.cx, y: g.bottom + bodyY, angle: bodyAngle, restY: g.bottom },
        head: { x: g.cx + headX, y: g.headCy + headMovementY, rx: g.headR * 1.15, ry: g.headR * 1.1, angle: headAngle },
        body: { x: g.cx, y: g.bottom - g.bodyH * 0.5, rx: g.bodyW * 0.62, ry: g.bodyH * 0.55, angle: 0 },
      }
      options.onFrame?.(state)
    }

    /** 主循环。 */
    function loop(now) {
      if (!state.running) return
      draw(now)
      // 随机眨眼
      if (now > state.blinkAt) {
        state.blinkUntil = now + 110
        state.blinkAt = now + 2600 + Math.random() * 3200
      }
      requestAnimationFrame(loop)
    }

    /**
     * 命中测试（形状近似，web 模式没有逐像素 Alpha）。
     * @param {number} clientX 屏幕 x。
     * @param {number} clientY 屏幕 y。
     * @returns {boolean} 是否命中角色。
     */
    function hitTest(clientX, clientY) {
      const hit = state.hit
      if (!hit || state.hidden) return false
      const { pivot, head, body } = hit
      const dx = clientX - pivot.x
      const dy = clientY - pivot.y
      const cos = Math.cos(pivot.angle)
      const sin = Math.sin(pivot.angle)
      const x = pivot.x + dx * cos + dy * sin
      const y = pivot.restY - dx * sin + dy * cos
      const inside = (shape) => {
        const localX = x - shape.x
        const localY = y - shape.y
        const cos = Math.cos(shape.angle)
        const sin = Math.sin(shape.angle)
        const ex = (localX * cos + localY * sin) / shape.rx
        const ey = (-localX * sin + localY * cos) / shape.ry
        return ex * ex + ey * ey <= 1
      }
      return inside(head) || inside(body)
    }

    return {
      start() {
        state.startedAt = performance.now()
        state.blinkAt = state.startedAt + 1500
        requestAnimationFrame(loop)
      },
      stop() {
        state.running = false
      },
      hitTest,
      setMood(mood, seconds = 6) {
        state.mood = Object.hasOwn(MOODS, mood) ? mood : 'idle'
        state.moodUntil = performance.now() + seconds * 1000
      },
      performAction({ mood, vector, reset, at, group, clearGroups, durationMs }) {
        if (reset) {
          state.mood = 'idle'
          state.moodUntil = 0
          state.gestures.clear()
          state.actionMoods.clear()
          return
        }
        for (const key of Array.isArray(clearGroups) ? clearGroups : []) {
          state.gestures.delete(key)
          state.actionMoods.delete(key)
        }
        if (group) {
          state.gestures.delete(group)
          state.actionMoods.delete(group)
        }
        const now = performance.now()
        const elapsed = Number.isFinite(at) ? Math.max(0, Date.now() - at) : 0
        const duration = Math.max(1, Number(vector?.durationMs ?? durationMs) || 600)
        if (mood) {
          const key = group ?? 'mood'
          const until = group ? Infinity : now + Math.max(0, duration - elapsed)
          state.actionMoods.delete(key)
          if (until > now) state.actionMoods.set(key, { mood: Object.hasOwn(MOODS, mood) ? mood : 'idle', until })
        }
        const motion = vector?.motion
        const held = !!group && heldMotions.has(motion)
        if (!Object.hasOwn(motionPoses, motion) || (!held && elapsed >= duration)) return
        const direction = vector.direction < 0 ? -1 : 1
        const strength = Number.isFinite(vector.strength) ? Math.max(0, Math.min(1.4, vector.strength)) : 1
        state.gestures.set(group ?? motion, { motion, start: now - elapsed, duration, direction, strength, held })
      },
      setSaying(seconds = 2.5) {
        state.sayingUntil = performance.now() + seconds * 1000
      },
      setOutfit(wearing, temporary) {
        state.outfit = new Set([...(Array.isArray(wearing) ? wearing : []), ...(Array.isArray(temporary) ? temporary : [])])
      },
      setShape(shape, scale = 1) {
        state.shape = shape
        state.scale = Math.min(2, Math.max(0.5, Number(scale) || 1))
      },
      setHidden(hidden) {
        state.hidden = !!hidden
        document.body.classList.toggle('standby', !!hidden)
      },
      poke() {
        state.lastStrokeAt = performance.now()
        state.mood = 'happy'
        state.moodUntil = performance.now() + 2500
      },
      state,
    }
  }

  window.DeepFishWebCharacter = { createWebCharacter }
})()
