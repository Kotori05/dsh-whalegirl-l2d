/**
 * 视觉状态 → 渲染器命令。
 *
 * 原版 DeepFish 的 Player.cs 在换体型/换衣服时会直接往运行时发 `exp` / `view` / `anchor`；
 * 插件早期只改了设置文件，模型没收到指令，于是「Agent 说换长裙但画面没变」。
 * 这里把那张对照表恢复出来，统一由 supervisor 在渲染器启动后与状态变化时下发。
 */

/** 体型：对应表情名与取景参数（数值取自原版 Model.cs）。 */
export const SHAPES = {
  small: { body: '体型1', zoom: 1.626, centerY: 0.319 },
  chibi: { body: '体型2', zoom: 3.4, centerY: 0.53 },
  full: { body: null, zoom: 1.0, centerY: 0 },
}

/** 体型表情全集（切换时未选中的要显式关掉）。 */
export const SHAPE_BODIES = { small: '体型1', chibi: '体型2' }

/** 服装/配饰：Agent 用的名字 → 模型里的表情名。 */
export const OUTFIT_EXPRESSIONS = {
  '长裙': '裙子切换',
  '胸口衣服': '胸口衣服',
  '脱鞋': '脱鞋',
  '收起尾巴': '尾巴开关',
  '黑框眼镜': '黑框眼镜',
  '单片眼镜': '单片眼镜',
  '钢盆': '钢盆',
  '兔牙': '兔牙',
}

/**
 * 把视觉状态翻译成渲染器命令。
 * @param {{ shape?: string, wearing?: string[] }} state 视觉状态。
 * @returns {string[]} 命令列表。
 */
export function visualCommands(state = {}) {
  const shape = SHAPES[state.shape] ?? SHAPES.small
  const worn = new Set((state.wearing ?? []).map(String))
  const commands = []
  for (const expression of Object.values(SHAPE_BODIES)) {
    commands.push(`exp ${expression} ${shape.body === expression ? 1 : 0}`)
  }
  for (const [label, expression] of Object.entries(OUTFIT_EXPRESSIONS)) {
    commands.push(`exp ${expression} ${worn.has(label) ? 1 : 0}`)
  }
  commands.push(`view ${shape.zoom} 0 ${shape.centerY}`, 'settle')
  return commands
}
