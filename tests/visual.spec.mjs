/** 视觉状态 → 渲染器命令（原版 Player.cs 的 exp/view/settle 流程）。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { OUTFIT_EXPRESSIONS, SHAPES, visualCommands } from '../src/visual.js'

test('小只 + 长裙：带体型1、长裙、view 与 settle', () => {
  const commands = visualCommands({ shape: 'small', wearing: ['长裙'] })
  assert.ok(commands.includes('exp 体型1 1'), '体型1 要打开')
  assert.ok(commands.includes('exp 体型2 0'), '体型2 要关掉')
  assert.ok(commands.includes('exp 裙子切换 1'), '长裙要打开')
  assert.ok(commands.includes('exp 胸口衣服 0'), '没穿的要显式关掉')
  assert.ok(commands.includes('view 1.626 0 0.319'), '小只取景参数')
  assert.equal(commands.at(-1), 'settle')
})

test('Q 版用体型2 + 3.4 倍取景', () => {
  const commands = visualCommands({ shape: 'chibi', wearing: [] })
  assert.ok(commands.includes('exp 体型2 1'))
  assert.ok(commands.includes('exp 体型1 0'))
  assert.ok(commands.includes('view 3.4 0 0.53'))
})

test('全身模式两个体型都关掉，取景回 1.0', () => {
  const commands = visualCommands({ shape: 'full' })
  assert.ok(commands.includes('exp 体型1 0'))
  assert.ok(commands.includes('exp 体型2 0'))
  assert.ok(commands.includes('view 1 0 0'))
})

test('未知体型退回小只，服装表覆盖八个配饰', () => {
  const commands = visualCommands({ shape: '???', wearing: Object.keys(OUTFIT_EXPRESSIONS) })
  assert.ok(commands.includes(`view ${SHAPES.small.zoom} 0 ${SHAPES.small.centerY}`))
  for (const expression of Object.values(OUTFIT_EXPRESSIONS)) {
    assert.ok(commands.includes(`exp ${expression} 1`), `${expression} 应该打开`)
  }
})
