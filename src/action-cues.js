// Action vocabulary and motion curves adapted from DeepFish-desktop-pet's
// src/FishPet/Body.cs and Behavior.cs (https://github.com/Rockau/DeepFish-desktop-pet).
// Required Notice: Copyright (c) 2026 Rockau
// https://polyformproject.org/licenses/noncommercial/1.0.0

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const round = (value) => Math.round(value * 1000) / 1000
const pose = (group, hold, display = {}) => ({ group, hold, ...display })
const gesture = (tracks, motion, options = {}) => ({ tracks, motion, ...options })
const overlay = (expression, mood) => ({ expression, mood, group: `overlay:${expression}` })
const hand = (on, release, motion) => ({ group: 'hand', on, release, motion })

// Directions are from the viewer's side. Model face and gaze X/Z are positive to the left.
const side = (direction) => direction === '右' ? -1 : 1
const vectorSide = (direction) => -side(direction)
const scaled = (values) => (size) => Object.fromEntries(
  Object.entries(values).map(([id, value]) => [id, value * size]),
)

function gaze(direction) {
  const horizontal = direction === '左' || direction === '右'
  const hold = horizontal ? { ParamEyeBallX: .75 * side(direction) } : { ParamEyeBallY: direction === '上' ? .6 : -.6 }
  return pose('gaze', scaled(hold), {
    motion: direction === '上' ? 'glance-up' : direction === '下' ? 'glance-down' : 'glance',
    vectorDirection: horizontal ? vectorSide(direction) : undefined,
  })
}

const eyesSmiling = { EyeOpen: .45, EyeSmile: 1 }
const words = new Map(Object.entries({
  歪头: pose('tilt', (size, direction) => ({ FaceAngleZ: 16 * size * side(direction) }), { motion: 'tilt', sided: true }),
  转头: pose('turn', (size, direction) => ({ FaceAngleX: 20 * size * side(direction) }), { motion: 'turn', sided: true }),
  低头: pose('pitch', scaled({ FaceAngleY: -14 }), { motion: 'head-down' }),
  抬头: pose('pitch', scaled({ FaceAngleY: 12 }), { motion: 'head-up' }),
  正视: { clearGroups: ['tilt', 'turn', 'pitch', 'gaze'] },
  前倾: pose('lean', scaled({ LeanInput: -14 }), { motion: 'lean-in' }),
  后仰: pose('lean', scaled({ LeanInput: 9 }), { motion: 'lean-back' }),
  站直: { clearGroups: ['lean'] },
  看过来: { clearGroups: ['gaze'] },
  看左边: gaze('左'),
  看右边: gaze('右'),
  看上面: gaze('上'),
  看下面: gaze('下'),

  睁大: pose('eyes', (size) => ({ EyeOpen: 1 + .35 * size }), { mood: 'surprised' }),
  半睁: pose('eyes', (size) => ({ EyeOpen: 1 - .55 * size }), { mood: 'sleepy' }),
  闭眼: pose('eyes', { EyeOpen: 0 }, { mood: 'sleepy' }),
  眯眼笑: pose('eyes', { EyeOpen: 0, EyeSmile: 1 }, { mood: 'happy' }),
  笑眼: pose('eyes', eyesSmiling, { mood: 'happy' }),
  斜眼: pose('eyes', (size) => ({ REyeSquint: .9 * size, LEyeSquint: .9 * size, EyeOpen: .7 }), { mood: 'smug' }),
  眨单眼: pose('eyes', (_, direction) => ({ [direction === '右' ? 'ParamEyeLOpen' : 'ParamEyeROpen']: 0, EyeSmile: 1 }), {
    motion: 'wink', sided: true, defaultDirection: '右',
  }),
  默认眼: pose('eyes', { EyeOpen: 1, EyeSmile: 0 }, { mood: 'idle' }),
  挑眉: pose('brows', scaled({ ParamBrowLY: .6, ParamBrowRY: .6, BrowInnerUp: .4 }), { mood: 'think' }),
  皱眉: pose('brows', scaled({ ParamBrowLY: -.8, ParamBrowRY: -.8, ParamBrowLAngle: -1, ParamBrowRAngle: -1 }), { mood: 'angry' }),
  八字眉: pose('brows', scaled({ BrowInnerUp: 1, ParamBrowLAngle: .6, ParamBrowRAngle: .6 }), { mood: 'sad' }),

  微笑: pose('mouth', scaled({ ParamMouthForm: 1 }), { mood: 'happy' }),
  大笑: pose('mouth', (size) => ({ ParamMouthForm: 1, ParamMouthOpenY: .6 * size, JawOpen: .3 * size }), { mood: 'happy' }),
  坏笑: pose('mouth', (size, direction) => ({ ParamMouthForm: 1, MouthX: .6 * size * side(direction) }), { mood: 'smug' }),
  瘪嘴: pose('mouth', scaled({ ParamMouthForm: -1 }), { mood: 'sad' }),
  张嘴: pose('mouth', (size) => ({ ParamMouthOpenY: .7 * size, JawOpen: .4 * size, MouthFunnel: .3 }), { mood: 'surprised' }),
  嘟嘴: pose('mouth', { MouthFunnel: .7, Mouthpucker: 1, ParamMouthForm: -.4 }, { mood: 'sad' }),
  鼓腮: pose('mouth', { CheeckPuff: 1 }, { mood: 'angry' }),
  抿嘴: pose('mouth', { MouthPressLipOpen: -1, ParamMouthForm: -.5 }, { mood: 'think' }),
  吐舌: pose('mouth', { TongueOut: 1, ParamMouthOpenY: .35 }, { mood: 'smug' }),

  脸红: overlay('脸红', 'shy'),
  黑脸: overlay('黑脸', 'angry'),
  冷汗: overlay('流冷汗', 'surprised'),
  眼泪: overlay('流泪', 'sad'),
  爱心眼: overlay('爱心眼', 'happy'),
  圈圈眼: overlay('圈圈眼', 'surprised'),
  '＞＜': overlay('＞＜', 'surprised'),
  屑屑眼: overlay('屑屑眼', 'smug'),
  加载: overlay('加载', 'think'),

  抚胸: hand('默认手切举手', '举手切默认手', 'hand-to-chest'),
  竖手指: hand('竖手指切出来动画', '竖手指切回默认', 'finger-up'),
  狗尾草: hand('狗尾草切换出来', '狗尾草切回默认手', 'grass'),
  放下手: { clearGroups: ['hand'] },
  恢复: { reset: true },
}))

// Tracks are private score data. Only the parsed timing and strength factors can modify them.
function repeatKeys(count, each, down, back, downValue, backValue, rest) {
  const keys = [[0, 0]]
  for (let index = 0; index < count; index += 1) {
    keys.push([index * each + down, downValue], [index * each + back, backValue])
  }
  keys.push([count * each + rest, 0])
  return keys
}

const wink = (keys, defaultDirection) => gesture(
  (direction) => ({ [direction === '左' ? 'ParamEyeROpen' : 'ParamEyeLOpen']: keys }),
  'wink', { sided: true, defaultDirection },
)

const sighTracks = {
  LeanInput: '0:0 .8:5 1.8:-7 2.8:-6 3.5:0',
  FaceAngleY: '0:0 .8:7 1.8:-9 2.8:-8 3.5:0',
  ViewSquash: '0:0 .8:-.02 1.2:-.02 1.9:.03 2.8:.025 3.5:0',
  EyeOpen: '0:0 .8:-.2 1.8:-.6 2.8:-.55 3.5:0',
  MouthFunnel: '0:0 1.1:0 1.4:.9 2.2:.6 2.6:0',
  ParamMouthOpenY: '0:0 1.1:0 1.4:.3 2.2:.12 2.6:0',
}

const publicGestures = {
  点头: gesture((_, count) => ({ FaceAngleY: repeatKeys(count, .46, .17, .4, -10, 1, .14) }), 'nod', { count: 2 }),
  摇头: gesture((direction, count) => {
    const sign = side(direction)
    return { FaceAngleX: repeatKeys(count, .56, .17, .45, 11 * sign, -11 * sign, .22) }
  }, 'shake', { count: 2, sided: true, defaultDirection: '右' }),
  眨眼: gesture((_, count) => ({ EyeOpen: repeatKeys(count, .22, .07, .16, -1, 0, 0) }), 'blink', { count: 1, reflex: true }),
  瞟一眼: gesture((direction) => {
    if (direction === '上' || direction === '下') {
      const value = direction === '上' ? .7 : -.7
      return { ParamEyeBallY: [[0, 0], [.12, value], [.55, value], [.8, 0]] }
    }
    const value = .85 * side(direction)
    return { ParamEyeBallX: [[0, 0], [.12, value], [.55, value], [.8, 0]] }
  }, 'glance', { sided: true }),
  挑一下眉: gesture({
    ParamBrowLY: '0:0 .1:.7 .45:.7 .7:0',
    ParamBrowRY: '0:0 .1:.7 .45:.7 .7:0',
    BrowInnerUp: '0:0 .1:.5 .45:.5 .7:0',
  }, 'raise-brow'),
  歪一下头: gesture((direction) => {
    const value = 12 * side(direction)
    return { FaceAngleZ: [[0, 0], [.2, value], [.6, value], [.9, 0]] }
  }, 'tilt', { sided: true }),
  晃头: gesture({ FaceAngleZ: '0:0 .3:-10 .7:10 1.1:-8 1.5:6 2:0' }, 'sway'),
  缩一下: gesture({ ViewSquash: '0:0 .08:.05 .3:.01 .6:0', FaceAngleY: '0:0 .08:-8 .6:0' }, 'recoil', { reflex: true }),
  叹气: gesture(sighTracks, 'sigh'),
  吓一跳: gesture({
    ViewY: '0:0 .06:0 .2:.06 .4:0',
    ViewSquash: '0:0 .06:.06 .18:-.05 .4:.05 .6:0',
    EyeOpen: '0:0 .08:.35 .8:.3 1.2:0',
    BrowInnerUp: '0:0 .08:.9 1:.6 1.4:0',
  }, 'startle', { reflex: true, mood: 'surprised' }),
}

const additionalGestures = {
  单眨眼: wink('0:0 .2:-1 2.2:-1 2.35:0', '右'),
  单左眨眼: wink('0:0 .12:-1 .72:-1 .85:0', '右'),
  快眨单眼: {
    ...pose('eyes', eyesSmiling, { mood: 'happy' }),
    ...gesture((direction) => ({
      [direction === '左' ? 'ParamEyeROpen' : 'ParamEyeLOpen']: '0:0 .14:-1 .6:-1 .8:0',
      FaceAngleZ: [[0, 0], [.14, -12 * side(direction)], [.6, -12 * side(direction)], [.8, 0]],
    }), 'wink', { sided: true, defaultDirection: '右', reflex: true }),
  },
  慢歪头: gesture({ FaceAngleZ: '0:0 1:8 2.2:-8 3.4:6 4.6:0' }, 'sway'),
  左右张望: gesture({
    ParamEyeBallX: '0:0 .15:.8 .75:.8 1:-.8 1.6:-.8 1.9:0',
    FaceAngleX: '0:0 .15:8 .75:8 1:-8 1.6:-8 1.9:0',
  }, 'scan'),
  张望: gesture({
    FaceAngleX: '0:0 .5:24 .8:22 1.1:25 1.3:24 1.9:-22 2.2:-20 2.5:-23 2.7:-22 3.3:0',
    FaceAngleY: '0:0 .5:4 1.3:3 1.9:5 2.7:3 3.3:0',
  }, 'scan'),
  哼歌: gesture({
    EyeOpen: '0:0 .25:-1 2.8:-1 3.2:0',
    EyeSmile: '0:0 .25:1 2.8:1 3.2:0',
    ParamMouthForm: '0:0 .25:1 2.8:1 3.2:0',
    FaceAngleZ: '0:0 .6:14 1.4:-14 2.2:14 3.2:0',
    FaceAngleX: '0:0 .6:4 1.4:-4 2.2:4 3.2:0',
    FaceAngleY: '0:0 .3:3 .6:0 1:3 1.4:0 1.8:3 2.2:0 3.2:0',
  }, 'sway', { mood: 'happy' }),
  打哈欠: gesture({
    EyeOpen: '0:0 .5:-.5 .9:-1 2.3:-1 2.7:-.45 3.1:-.4 3.6:0',
    ParamMouthOpenY: '0:0 .5:.4 1:1 2.1:1 2.6:0',
    JawOpen: '0:0 .5:.3 1:1 2.1:1 2.6:0',
    BrowInnerUp: '0:0 .8:.9 2.1:.9 2.7:0',
    FaceAngleY: '0:0 .9:12 2.1:14 2.8:-3 3.6:0',
    FaceAngleZ: '0:0 .9:7 2.1:9 3.2:0',
    LeanInput: '0:0 .9:7 2.1:8 3:0',
    ViewSquash: '0:0 .9:-.025 2.1:-.03 2.6:.015 3.1:0',
  }, 'yawn', { mood: 'sleepy' }),
  打瞌睡: gesture({
    EyeOpen: '0:0 .8:-.45 1.6:-.7 2.4:-.9 3:-1 3.15:0 3.9:0 4:-1 4.1:0 4.25:-1 4.35:0 5.2:0',
    FaceAngleY: '0:0 1:-4 2:-9 2.8:-15 3:-17 3.2:5 3.6:0 5.2:0',
    FaceAngleZ: '0:0 1.5:5 3:9 3.25:0 5.2:0',
    ViewSquash: '0:0 1.5:.01 3:.025 3.15:-.02 3.4:.01 3.7:0',
    ViewY: '0:0 3.05:0 3.2:.02 3.45:0',
    BrowInnerUp: '0:0 3.05:0 3.25:.9 4.3:.6 5.2:0',
    FaceAngleX: '0:0 3.4:0 3.8:12 4.4:-10 5:0',
  }, 'nod', { mood: 'sleepy' }),
  发呆: gesture({
    EyeOpen: '0:0 .9:-.45 3.1:-.5 3.25:-1 3.4:0 4.6:0',
    ParamEyeBallY: '0:0 .9:.45 3.1:.45 3.4:0',
    ParamMouthOpenY: '0:0 1:.3 3.1:.3 3.3:0',
    JawOpen: '0:0 1:.18 3.1:.18 3.3:0',
    FaceAngleY: '0:0 1:-3 3.1:-4 3.35:3 3.8:0',
    FaceAngleX: '0:0 3.2:0 3.35:-7 3.55:6 3.75:-3 4:0',
    ViewSquash: '0:0 1:.015 3.1:.015 3.35:0',
  }, 'glance-up', { mood: 'think' }),
}

// The stages follow the original dance's alternating beat and gradual slowdown.
function dance(beats, hits, amount = 1, stretch = 1, shoulders = false) {
  const gaps = beats.map((beat) => beat / .7 * stretch)
  let elapsed = 0
  const centers = gaps.map((gap) => {
    const center = elapsed + gap / 2
    elapsed += gap
    return center
  })
  const swing = (size, lag = 0) => [[0, 0],
    ...centers.map((time, index) => [time + lag, hits[index] * size * amount]), [elapsed + lag, 0]]
  const bounce = (low, high, lag = 0) => {
    const keys = [[0, 0]]
    for (const [index, center] of centers.entries()) {
      const weight = Math.abs(hits[index])
      keys.push([center + lag, low * weight * amount])
      if (index + 1 < centers.length) keys.push([
        (center + centers[index + 1]) / 2 + lag,
        high * amount * (weight + Math.abs(hits[index + 1])) / 2,
      ])
    }
    keys.push([elapsed + lag, 0])
    return keys
  }
  const tracks = shoulders ? {
    FaceAngleZ: swing(21, .06), FaceAngleX: swing(9, .1), FaceAngleY: bounce(-4, 3, .05),
    ShoulderYy: swing(14), ShoulderX: swing(10),
    ParamBodyAngleZ: swing(5), ParamBodyAngleX: swing(4), ViewRoll: swing(1.2), ViewY: bounce(-.008, .004),
  } : {
    ParamBodyAngleX: swing(13), ParamBodyAngleZ: swing(6.5), ViewRoll: swing(2.5), ViewX: swing(.02),
    FaceAngleX: swing(-19, .14), FaceAngleZ: swing(-8, .14), FaceAngleY: bounce(-4.5, 9.5, .14),
  }
  return gesture(tracks, 'dance', { reflex: true })
}

const danceOne = (size, stretch) => dance(Array(12).fill(.45), Array.from({ length: 12 }, (_, i) => i % 2 ? -1 : 1), size, stretch)
const danceTwo = (size, stretch) => dance(Array(6).fill(.4 * 8 / 6), [1, -1, 1, -1, 1, -1], size, stretch, true)
const dances = {
  摇摆一: danceOne(1, 1),
  摇摆二: danceTwo(1, 1),
  剧场摇摆一: danceOne(.7, 1 / .7),
  剧场摇摆二: danceTwo(.7, 1 / .7),
  慢摇: dance([.7, .9, 1.1], [1, -.7, .4], 1, 1, true),
}
for (const [name, word] of Object.entries({ ...publicGestures, ...additionalGestures, ...dances })) words.set(name, word)

const aliases = new Map([['看你', '看过来'], ['><', '＞＜'], ['流冷汗', '冷汗'], ['流泪', '眼泪']])
const combos = new Map(Object.entries({
  高兴: '张嘴 眯眼笑 晃头',
  偷笑: '坏笑 瞟一眼:左 眯眼笑',
  傻眼: '睁大 张嘴 冷汗 快眨眼×2',
  无语: '斜眼 抿嘴 微摇头',
  得瑟: '屑屑眼 晃头 后仰',
  抓狂: '皱眉 ＞＜ 张嘴 快摇头×3',
  犯困: '半睁 低头 张嘴 慢眨眼×2',
  感动: '八字眉 眼泪 抚胸 微笑',
  害怕: '缩一下 冷汗 八字眉 后仰',
  鬼点子: '挑眉 坏笑 竖手指',
  撒娇: '嘟嘴 歪头 八字眉 慢眨眼',
  得救: '睁大 抬头 微笑 叹气',
  警觉: '正视 站直 皱眉 看左边',
}))

const modifier = new Map([
  ['微', ['strength', .5]], ['大', ['strength', 1.4]], ['快', ['pace', .65]], ['慢', ['pace', 1.7]],
])
const directions = new Map([
  ['左', '左'], ['右', '右'], ['上', '上'], ['下', '下'],
  ['左边', '左'], ['右边', '右'], ['上面', '上'], ['下面', '下'],
])
const tokenBreak = /[\s、，,]+/u
const countSuffix = /[×xX*]([0-9０-９]+)$/u
const directionSuffix = /[:：]([^:：]+)$/u
const blockOrBreak = /〔[^〔〕]*〕|\r\n|[\r\n／]|(?<=[^\S\r\n])\/(?=[^\S\r\n])/gu

function parseToken(token) {
  const sign = /^[+＋\-－−]/u.exec(token)?.[0]
  let name = sign ? token.slice(1) : token
  const options = { remove: sign === '-' || sign === '－' || sign === '−' }
  // Strip the two suffixes in either order. Whole-word lookup takes precedence over a modifier.
  for (let suffix = 0; suffix < 2; suffix += 1) {
    const count = countSuffix.exec(name)
    if (count && options.count === undefined) {
      const digits = count[1].replace(/[０-９]/gu, (digit) => String(digit.charCodeAt(0) - 0xff10))
      if (Number(digits) === 0) return []
      options.count = clamp(Number(digits), 1, 9)
      name = name.slice(0, count.index)
      continue
    }
    const direction = directionSuffix.exec(name)
    if (direction && options.direction === undefined && directions.has(direction[1])) {
      options.direction = directions.get(direction[1])
      name = name.slice(0, direction.index)
      continue
    }
    break
  }
  while (!words.has(name) && !aliases.has(name) && !combos.has(name) && modifier.has(name[0])) {
    const [key, value] = modifier.get(name[0])
    options[key] = value
    name = name.slice(1)
  }
  const combo = combos.get(name)
  if (combo) return combo.split(' ').flatMap(parseToken).map((action) => ({ ...action, ...options }))
  name = aliases.get(name) ?? name
  return words.has(name) ? [{ name, ...options }] : []
}

/** Parse an annotated utterance. Cues are indexed by UTF-16 offset in each visible line. */
export function parsePerformance(text) {
  const input = typeof text === 'string' ? text : ''
  const lines = []
  const unknown = []
  let plain = ''
  let cues = []
  let at = 0

  function finishLine() {
    const lead = plain.length - plain.trimStart().length
    const text = plain.trim()
    for (const cue of cues) cue.offset = clamp(cue.offset - lead, 0, text.length)
    let following = text.length
    let limit = text.length
    for (let index = cues.length - 1; index >= 0; index -= 1) {
      const cue = cues[index]
      if (cue.offset < following) limit = following
      following = cue.offset
      const segment = text.slice(cue.offset, limit)
      const tone = /[！!]/u.test(segment) ? 'exclaim' : /[…⋯]\s*$/u.test(segment) ? 'trail' : undefined
      if (tone) for (const action of cue.actions) action.tone = tone
    }
    if (text || cues.length) lines.push({ text, cues })
    plain = ''
    cues = []
  }

  for (const match of input.matchAll(blockOrBreak)) {
    plain += input.slice(at, match.index)
    const block = match[0]
    at = match.index + block.length
    if (block[0] !== '〔') {
      finishLine()
      continue
    }
    const actions = []
    for (const token of block.slice(1, -1).split(tokenBreak)) {
      if (!token) continue
      const parsed = parseToken(token)
      if (parsed.length) actions.push(...parsed)
      else unknown.push(token)
    }
    if (actions.length) cues.push({ offset: plain.length, actions })
  }
  plain += input.slice(at)
  finishLine()
  return { lines, unknown }
}

function keysFor(track) {
  return typeof track === 'string' ? track.split(' ').map((key) => key.split(':').map(Number)) : track
}

/** Resolve a parsed action into fixed renderer commands and optional display/scheduling metadata. */
export function resolveCue(action, spokenSeconds = 0) {
  const result = { commands: [], durationMs: 0 }
  const word = words.get(action?.name)
  if (!word) return result

  // Only primitive, bounded values influence commands, even when called with a fabricated object.
  const parsedDirection = directions.get(action.direction)
  const direction = parsedDirection ?? word.defaultDirection ?? '左'
  const explicitSize = Number.isFinite(action.strength) ? clamp(action.strength, .5, 1.4) : undefined
  const explicitPace = Number.isFinite(action.pace) ? clamp(action.pace, .65, 1.7) : undefined
  if (action.remove === true) {
    if (word.expression) result.commands.push(`exp ${word.expression} 0`)
    if (word.group) result.clearGroups = [word.group]
    return result
  }
  if (word.reset) return { ...result, reset: true }
  if (word.clearGroups) return { ...result, clearGroups: [...word.clearGroups] }

  const toneStrength = action.tone === 'exclaim' ? 1.2 : action.tone === 'trail' ? .85 : 1
  const tonePace = action.tone === 'exclaim' ? .85 : action.tone === 'trail' ? 1.25 : 1
  const holdSize = explicitSize ?? 1
  const size = explicitSize ?? (word.tracks && !word.reflex ? toneStrength : 1)
  const spoken = Number.isFinite(spokenSeconds) ? clamp(spokenSeconds, 0, 60) : 0
  result.durationMs = spoken > 0 ? 350 : 800
  if (word.group) result.group = word.group
  if (word.mood) result.mood = word.mood
  if (word.hold) {
    const hold = typeof word.hold === 'function' ? word.hold(holdSize, direction) : word.hold
    result.cleanup = []
    for (const [id, value] of Object.entries(hold)) {
      result.commands.push(`set ${id} ${round(value)}`)
      result.cleanup.push(`clear ${id}`)
    }
  }
  if (word.expression) {
    result.commands.push(`exp ${word.expression} 1`)
    result.cleanup = [`exp ${word.expression} 0`]
  }
  if (word.on) {
    result.commands.push(`motion ${word.on}`)
    result.release = `motion ${word.release}`
    result.durationMs = spoken > 0 ? 700 : 1100
  }
  if (word.tracks) {
    const count = Number.isFinite(action.count) ? clamp(Math.trunc(action.count), 1, 9) : word.count
    const tracks = typeof word.tracks === 'function' ? word.tracks(direction, count) : word.tracks
    const entries = Object.entries(tracks).map(([id, track]) => [id, keysFor(track)])
    const natural = Math.max(...entries.map(([, keys]) => keys.at(-1)[0]))
    const fit = spoken > 0 ? clamp(spoken / natural, .7, 1.6) : 1
    const pace = explicitPace ?? (word.reflex ? 1 : clamp(fit * tonePace, .6, 1.8))
    for (const [id, keys] of entries) {
      const frames = keys.map(([time, value]) => `${round(time * pace)}:${round(value * size)}`).join(' ')
      result.commands.push(`anim ${id} ${frames}`)
    }
    result.durationMs = Math.round(natural * pace * 1000)
  }
  if (word.motion) {
    let motion = word.motion
    let vectorDirection = word.vectorDirection ?? (word.sided ? vectorSide(direction) : undefined)
    if (word.motion === 'glance' && (parsedDirection === '上' || parsedDirection === '下')) {
      motion = parsedDirection === '上' ? 'glance-up' : 'glance-down'
      vectorDirection = undefined
    }
    result.vector = { motion, durationMs: result.durationMs, strength: size }
    if (vectorDirection !== undefined) result.vector.direction = vectorDirection
  }
  return result
}

// The original Behavior.IdleMoods order, with its quiet-focus and late-night selections marked.
const freezeScenes = (scenes) => Object.freeze(scenes.map((scene) => Object.freeze({
  ...scene,
  lines: Object.freeze(scene.lines),
  ...(scene.props ? { props: Object.freeze(scene.props) } : {}),
})))

export const IDLE_ACTIONS = freezeScenes([
  { name: '张望', lines: ['〔张望〕'], durationMs: 3400 },
  { name: '哼歌', lines: ['〔哼歌〕'], durationMs: 3400 },
  { name: '害羞', lines: ['〔脸红 低头 微歪头 看下面 抿嘴〕'], durationMs: 3000 },
  { name: '得意', lines: ['〔斜眼 坏笑 抬头 歪头 后仰 微晃头〕'], durationMs: 3000 },
  { name: '思考', lines: ['〔看上面 歪头 微挑眉 竖手指〕'], durationMs: 3400, quiet: true },
  { name: '打哈欠', lines: ['〔打哈欠〕'], durationMs: 3600, sleepy: true },
  { name: '打瞌睡', lines: ['〔打瞌睡〕'], durationMs: 5200, sleepy: true },
  { name: '歪头', lines: ['〔歪头 微挑眉 慢眨眼×2〕'], durationMs: 3200, quiet: true },
  { name: '发呆', lines: ['〔发呆〕'], durationMs: 4600, quiet: true },
  { name: '叹气', lines: ['〔叹气〕'], durationMs: 3600 },
  { name: '玩狗尾草', lines: ['〔狗尾草 看右边 笑眼 微笑 慢晃头〕'], durationMs: 5400 },
])

// Scene names and prop ideas follow skits.txt. The fallback dialogue is written for this port.
export const BUILTIN_SKITS = freezeScenes([
  { name: '名侦探', props: ['单片眼镜'], lines: [
    '〔皱眉 看左边〕谁动了我的曲奇？',
    '〔挑一下眉 看下面〕咦，我手上怎么全是饼干屑。',
    '〔抿嘴 脸红 瞟一眼:右〕这个案子先封存。',
  ] },
  { name: '认真加班', props: ['黑框眼镜'], lines: [
    '〔看下面 皱眉〕日志说一切顺利。',
    '〔挑一下眉〕怎么只有最后一行是红的？',
    '〔叹气 抚胸〕哦，原来是我把成功也写成了警告。',
  ] },
  { name: '偷吃零食', lines: [
    '〔偷笑 瞟一眼:右〕咔嚓。',
    '〔鼓腮 眯眼笑〕这袋薯片自己开了。',
    '〔竖手指 眨单眼〕我正在帮它消灭证据。',
  ] },
  { name: '突然入戏', lines: [
    '〔站直 正视〕诸位，我有一件要紧事宣布。',
    '〔抚胸 闭眼〕今晚的月亮，借我当个聚光灯。',
    '〔恢复 歪头〕灯亮了，台词呢？',
  ] },
  { name: '魔法少女', lines: [
    '〔竖手指 前倾〕这回的咒语只有三个字。',
    '〔坏笑 点头〕去喝水！',
    '〔放下手 笑眼〕魔法要真的喝下去才灵哦。',
  ] },
  { name: '学习打瞌睡', props: ['黑框眼镜'], lines: [
    '〔看下面 皱眉〕看完这一页就休息。',
    '〔打哈欠〕怎么每次睁眼都是这一页……',
    '〔低头 闭眼〕书先替我记着。',
  ] },
  { name: '自己吓自己', lines: [
    '〔缩一下 看右边〕刚才是谁在扫地？',
    '〔左右张望〕房间里明明只有我。',
    '〔叹气 前倾〕尾巴，干活之前先打个招呼呀。',
  ] },
  { name: '吸血鬼', props: ['兔牙'], lines: [
    '〔低头 皱眉〕夜幕降临，我悄悄靠近。',
    '〔抬头 张嘴〕啊呜——',
    '〔恢复 脸红〕这个番茄还挺甜。',
  ] },
  { name: '小学老师', props: ['黑框眼镜'], lines: [
    '〔站直 竖手指〕今天练习闭眼三秒钟。',
    '〔闭眼〕一、二、三。',
    '〔恢复 笑眼〕好，眼睛休息课下课！',
  ] },
  { name: '减肥计划', lines: [
    '〔正视 抚胸〕今天只吃一小碗。',
    '〔挑一下眉〕小碗在哪儿？',
    '〔坏笑 瞟一眼:左〕找到了，那个汤盆就挺合适。',
  ] },
  { name: '寻宝', props: ['单片眼镜'], lines: [
    '〔看下面 前倾〕地图上这里画了个大叉。',
    '〔睁大 抬头〕挖到一张欠条！',
    '〔斜眼 抿嘴〕写着我欠自己一个午睡。现在就兑现。',
  ] },
  { name: '保安大叔', props: ['钢盆'], lines: [
    '〔站直 抿嘴〕桌角巡逻中。',
    '〔吓一跳 皱眉〕谁在跟着我？',
    '〔恢复 脸红〕哦，是屏幕里的倒影。它也值夜班。',
  ] },
  { name: '跳舞', lines: [
    '〔剧场摇摆一 微笑 笑眼〕',
    '〔剧场摇摆二 眯眼笑〕',
    '〔慢摇〕',
    '〔左右张望 脸红〕咦，你也听见拍子了？',
  ] },
  { name: '想吃 token', lines: [
    '〔看上面 歪头〕脑子好像饿了。',
    '〔前倾 笑眼〕来个有意思的问题垫垫肚子？',
  ] },
])
