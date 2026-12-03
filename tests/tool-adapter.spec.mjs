/**
 * 工具适配器测试：Schema 清洗、工具定义、结果渲染、表合并。
 *
 * 重点验证「DSH 只接受 JSON Schema 子集」这条硬约束：minLength / minimum 这类
 * 关键字必须被清掉（否则 ctx.tools.register 会直接报错），但约束信息不能丢，
 * 要折进 description。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildToolDefinition, diffSchemas, mergeLiveSchemas, sanitizeJsonSchema, toContentBlocks, toParameterSchema } from '../src/tool-adapter.js'
import { TOOL_SCHEMAS } from '../src/tool-schemas.js'

/** 收集所有出现的关键字，检查是否越界。 */
function keywords(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out
  for (const [key, value] of Object.entries(node)) {
    out.add(key)
    if (key === 'properties') {
      for (const child of Object.values(value)) keywords(child, out)
    } else if (key === 'items' || key === 'oneOf') {
      if (Array.isArray(value)) value.forEach((child) => keywords(child, out))
      else keywords(value, out)
    }
  }
  return out
}

const ALLOWED = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples', 'oneOf'])

test('静态工具表：16 个工具，Schema 全在受支持子集内', () => {
  assert.equal(TOOL_SCHEMAS.length, 16)
  const names = TOOL_SCHEMAS.map((tool) => tool.name)
  for (const expected of ['say', 'look_in_mirror', 'look_back', 'set_activity', 'dress', 'get_state', 'focus', 'remember', 'recall', 'forget', 'update_settings', 'coax', 'recent_events', 'show', 'hide', 'quit']) {
    assert.ok(names.includes(expected), `缺少工具 ${expected}`)
  }
  for (const tool of TOOL_SCHEMAS) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 10, `${tool.name} 的描述太短`)
    // 注册用的是清洗后的版本，检查它落在受支持子集里
    const used = keywords(toParameterSchema(tool.inputSchema))
    for (const keyword of used) {
      assert.ok(ALLOWED.has(keyword), `${tool.name} 用了不支持的关键字 ${keyword}`)
    }
  }
})

test('say 的必填项是 text，且限制被折进描述', () => {
  const say = TOOL_SCHEMAS.find((tool) => tool.name === 'say')
  const params = toParameterSchema(say.inputSchema)
  assert.deepEqual(params.required, ['text'])
  assert.equal(params.properties.text.type, 'string')
  assert.match(params.properties.text.description ?? '', /1|2000/)
})

test('minLength / maximum 这类关键字被清掉', () => {
  const cleaned = sanitizeJsonSchema({
    type: 'string',
    minLength: 1,
    maxLength: 20,
    description: '原描述',
  })
  assert.equal(cleaned.minLength, undefined)
  assert.equal(cleaned.maxLength, undefined)
  assert.equal(cleaned.type, 'string')
  assert.match(cleaned.description, /原描述/)
  assert.match(cleaned.description, /最多 20 字/)
})

test('数组与嵌套对象也能清洗', () => {
  const cleaned = sanitizeJsonSchema({
    type: 'array',
    items: { type: 'string', maxLength: 5 },
  })
  assert.equal(cleaned.type, 'array')
  assert.equal(cleaned.items.type, 'string')
  assert.equal(cleaned.items.maxLength, undefined)
})

test('enum 保留，混合类型 enum 丢弃', () => {
  assert.deepEqual(sanitizeJsonSchema({ type: 'string', enum: ['a', 'b'] }).enum, ['a', 'b'])
  assert.equal(sanitizeJsonSchema({ type: 'string', enum: ['a', 1] }).enum, undefined)
})

test('参数对象根一定是 object', () => {
  assert.equal(toParameterSchema({ properties: { a: { type: 'string' } } }).type, 'object')
  assert.equal(toParameterSchema(undefined).type, 'object')
  assert.deepEqual(toParameterSchema(undefined).properties, {})
})

test('工具定义：名字、描述、参数、输出都齐', () => {
  const definition = buildToolDefinition({
    schema: { name: 'demo', description: '演示', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    backend: { ready: true, call: async () => ({ content: [{ type: 'text', text: '好的' }] }) },
    log: { warn() {}, debug() {}, info() {} },
    dataDir: '/tmp',
    getAttachments: () => null,
    runtimeHint: () => '桌宠没开',
  })
  assert.equal(definition.name, 'demo')
  assert.equal(definition.description, '演示')
  assert.equal(definition.parameters.type, 'object')
  assert.equal(typeof definition.execute, 'function')
  assert.equal(typeof definition.output.render, 'function')
})

test('后端没就绪时给的是人话错误', async () => {
  const definition = buildToolDefinition({
    schema: { name: 'demo', description: '演示', inputSchema: { type: 'object', properties: {} } },
    backend: { ready: false, call: async () => ({}) },
    log: { warn() {}, debug() {}, info() {} },
    dataDir: '/tmp',
    getAttachments: () => null,
    runtimeHint: () => '桌宠没开',
  })
  await assert.rejects(() => definition.execute({}, {}), /桌宠没开/)
})

test('运行时报错的结果会变成抛错（让 DSH 标成失败）', async () => {
  const definition = buildToolDefinition({
    schema: { name: 'demo', description: '演示', inputSchema: { type: 'object', properties: {} } },
    backend: { ready: true, call: async () => ({ isError: true, content: [{ type: 'text', text: '参数不对' }] }) },
    log: { warn() {}, debug() {}, info() {} },
    dataDir: '/tmp',
    getAttachments: () => null,
    runtimeHint: () => '桌宠没开',
  })
  await assert.rejects(() => definition.execute({}, {}), /参数不对/)
})

test('成功结果能渲染成内容块（文字）', async () => {
  const backend = { ready: true, call: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }) }
  const definition = buildToolDefinition({
    schema: { name: 'demo', description: '演示', inputSchema: { type: 'object', properties: {} } },
    backend,
    log: { warn() {}, debug() {}, info() {} },
    dataDir: '/tmp',
    getAttachments: () => null,
    runtimeHint: () => '桌宠没开',
  })
  const value = await definition.execute({}, {})
  const blocks = definition.output.render({}, value)
  assert.deepEqual(blocks, [{ type: 'text', text: '{"ok":true}' }])
})

test('图片结果在没有附件服务时落盘成文字提示', async () => {
  const blocks = await toContentBlocks({
    content: [
      { type: 'text', text: '{"meta":1}' },
      { type: 'image', mimeType: 'image/png', data: Buffer.from('fake-png').toString('base64') },
    ],
  }, {
    attachments: null,
    dataDir: process.env.TEMP || '/tmp',
    toolName: 'look_in_mirror',
    log: { warn() {} },
  })
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks[1].type, 'text')
  assert.match(blocks[1].text, /一张图片/)
})

test('图片结果能交给附件服务', async () => {
  const saved = []
  const blocks = await toContentBlocks({
    content: [{ type: 'image', mimeType: 'image/png', data: Buffer.from('abc').toString('base64') }],
  }, {
    attachments: {
      saveImage: async (input) => {
        saved.push(input)
        return { id: 'att-1' }
      },
    },
    dataDir: '/tmp',
    toolName: 'look_back',
    log: { warn() {} },
  })
  assert.equal(saved.length, 1)
  assert.deepEqual(blocks, [{ type: 'image', attachment: { id: 'att-1' } }])
})

test('运行时工具表优先、静态表兜底', () => {
  const live = [{ name: 'say', description: '运行时版本', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }]
  const merged = mergeLiveSchemas(live, TOOL_SCHEMAS)
  assert.equal(merged.length, TOOL_SCHEMAS.length)
  assert.equal(merged[0].description, '运行时版本')
  assert.equal(merged[0].inputSchema.properties.text.type, 'string')
})

test('差异比对能指出缺的、多的、变的', () => {
  const diff = diffSchemas(
    [{ name: 'say', inputSchema: { type: 'object', properties: {} } }, { name: 'new_tool', inputSchema: {} }],
    TOOL_SCHEMAS,
  )
  assert.ok(diff.missing.includes('look_back'))
  assert.ok(diff.extra.includes('new_tool'))
  assert.ok(diff.changed.includes('say'))
})
