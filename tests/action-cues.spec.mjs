import assert from 'node:assert/strict'
import test from 'node:test'
import { BUILTIN_SKITS, IDLE_ACTIONS, parsePerformance, resolveCue } from '../src/action-cues.js'
import { checkCommand } from '../src/l2df.js'

function resolve(name, seconds) {
  const parsed = parsePerformance(`〔${name}〕`)
  assert.deepEqual(parsed.unknown, [])
  assert.equal(parsed.lines[0].cues[0].actions.length, 1)
  return resolveCue(parsed.lines[0].cues[0].actions[0], seconds)
}

const publicWords = `歪头 转头 低头 抬头 正视 前倾 后仰 站直 看过来 看左边 看右边 看上面 看下面
睁大 半睁 闭眼 眯眼笑 笑眼 斜眼 眨单眼 挑眉 皱眉 八字眉 微笑 大笑 坏笑 瘪嘴 张嘴 嘟嘴 鼓腮 抿嘴 吐舌
脸红 黑脸 冷汗 眼泪 爱心眼 圈圈眼 ＞＜ 屑屑眼 抚胸 竖手指 狗尾草 放下手 点头 摇头 眨眼 瞟一眼
挑一下眉 歪一下头 晃头 缩一下 叹气 吓一跳 恢复`.split(/\s+/)

test('all documented public words resolve to whitelisted commands or explicit cleanup', () => {
  for (const name of publicWords) {
    const cue = resolve(name)
    assert.ok(cue.commands.length || cue.reset || cue.clearGroups?.length, name)
    for (const line of [...cue.commands, ...(cue.cleanup ?? []), ...(cue.release ? [cue.release] : [])]) {
      assert.equal(checkCommand(line).ok, true, name)
      assert.match(line, /^(?:set|anim|exp|motion|clear) /)
    }
  }
})

test('parser strips cue tags, splits outside tags, and reports offsets in UTF-16', () => {
  const show = parsePerformance(' 〔眨眼〕鲸🐳〔脸红〕呀  ／ 〔-脸红〕\r\nA/B / C〔点头／摇头\n瞟一眼：右〕D〔歪头〕  ')
  assert.deepEqual(show.lines.map(({ text }) => text), ['鲸🐳呀', '', 'A/B', 'CD'])
  assert.deepEqual(show.lines.map(({ cues }) => cues.map(({ offset }) => offset)), [[0, 3], [0], [], [1, 2]])
  assert.deepEqual(show.unknown, ['点头／摇头'])
  assert.equal(show.lines[3].cues[0].actions[0].name, '瞟一眼')
  assert.equal(parsePerformance('留下〔未闭合').lines[0].text, '留下〔未闭合')
})

test('held poses, overlays and hands declare only their own cleanup', () => {
  assert.deepEqual(resolve('微歪头：右').commands, ['set FaceAngleZ -8'])
  assert.deepEqual(resolve('微歪头：右').cleanup, ['clear FaceAngleZ'])
  assert.deepEqual(resolve('正视').clearGroups, ['tilt', 'turn', 'pitch', 'gaze'])
  assert.deepEqual(resolve('＋脸红').commands, ['exp 脸红 1'])
  assert.deepEqual(resolve('－脸红').commands, ['exp 脸红 0'])
  assert.deepEqual(resolve('＋脸红').cleanup, ['exp 脸红 0'])
  assert.deepEqual(resolve('抚胸').commands, ['motion 默认手切举手'])
  assert.equal(resolve('抚胸').release, 'motion 举手切默认手')
  assert.deepEqual(resolve('放下手').clearGroups, ['hand'])
  assert.deepEqual(resolve('恢复'), { commands: [], durationMs: 0, reset: true })
})

test('gesture timing honors precedence, count, pace, direction, and the length and tone of speech', () => {
  assert.deepEqual(resolve('大笑').commands, ['set ParamMouthForm 1', 'set ParamMouthOpenY 0.6', 'set JawOpen 0.3'])
  const one = resolve('慢点头×１')
  const three = resolve('快微点头×3')
  assert.equal(one.durationMs, 1020)
  assert.equal(three.durationMs, 988)
  assert.equal(three.commands[0].match(/:-5\b/g).length, 3)
  assert.equal(resolve('眨眼').durationMs, resolve('眨眼', 3).durationMs)
  assert.ok(resolve('叹气', 1).durationMs < resolve('叹气', 6).durationMs)
  assert.deepEqual(resolve('瞟一眼：右×２').vector, { motion: 'glance', durationMs: 800, strength: 1, direction: 1 })
  assert.equal(resolve('瞟一眼×2:下').vector.motion, 'glance-down')
  const [sharp, trailing] = parsePerformance('〔晃头〕好！／〔晃头〕好……').lines.map((line) => line.cues[0].actions[0])
  assert.ok(resolveCue(sharp).durationMs < resolveCue(trailing).durationMs)
})

test('unknown words and fabricated parsed actions cannot pass through raw commands', () => {
  const parsed = parsePerformance('〔clearall motion quit set FaceAngleX 25 竖手指：quit -黑框眼镜 constructor 点头×0〕好')
  assert.equal(parsed.lines[0].text, '好')
  assert.deepEqual(parsed.lines[0].cues, [])
  assert.deepEqual(parsed.unknown, ['clearall', 'motion', 'quit', 'set', 'FaceAngleX', '25', '竖手指：quit', '-黑框眼镜', 'constructor', '点头×0'])
  assert.deepEqual(resolveCue({ name: 'quit' }), { commands: [], durationMs: 0 })
  const bounded = resolveCue({ name: '点头', count: 1e10, strength: 100, pace: -100, direction: '右\nquit' }, Infinity)
  assert.equal(bounded.commands[0].match(/:-14\b/g).length, 9)
  assert.ok(bounded.commands.every((command) => checkCommand(command).ok && !/[\r\n]/.test(command)))
})

test('idle actions and fallback skits parse as performances with bounded renderer commands', () => {
  assert.deepEqual(IDLE_ACTIONS.filter((scene) => scene.quiet).map((scene) => scene.name), ['思考', '歪头', '发呆'])
  for (const scene of [...IDLE_ACTIONS, ...BUILTIN_SKITS]) {
    const parsed = parsePerformance(scene.lines.join('\n'))
    assert.equal(parsed.lines.length, scene.lines.length, scene.name)
    assert.deepEqual(parsed.unknown, [], scene.name)
    for (const line of parsed.lines) {
      assert.ok(line.cues.length, scene.name)
      for (const cue of line.cues) {
        for (const action of cue.actions) {
          const resolved = resolveCue(action)
          assert.ok(resolved.commands.every((command) => checkCommand(command).ok), scene.name)
          assert.ok(Number.isFinite(resolved.durationMs) && resolved.durationMs <= 12000, scene.name)
        }
      }
    }
  }
})
