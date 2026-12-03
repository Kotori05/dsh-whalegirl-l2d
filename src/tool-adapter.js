/**
 * DSH 原生工具适配器：把 DeepFish 的工具表注册成 DSH 原生工具。
 *
 * 任务书 §6.2：移除安装链路对 `dafeiyu-mcp` 的依赖；`Tools.cs` 仍是工具定义与
 * 执行语义的唯一来源；Host 把这些 Schema 映射成 DSH 原生工具；调用经本机认证
 * API 转发给运行时；返回值、图片和错误格式保持原有语义。
 *
 * 为什么不用 `defineTool()`：DSH 的 `defineTool` 来自 `@deepseek-ai/dsh-tools`，
 * 而 `link:` 安装的插件解析不到 DSH 自己的依赖树（Node 按真实路径找模块）。
 * `ctx.tools.register()` 接受的本来就是**已编译的 object-rooted JSON Schema**
 * （和 MCP 的 inputSchema 同形），所以这里直接产出 ToolDefinition，零第三方依赖。
 *
 * 关键约束：DSH 只接受 JSON Schema 的**受支持子集**（type/enum/const/
 * properties/required/additionalProperties/items/oneOf/description/title/
 * default/examples）。`minLength`、`maximum` 这类不支持的关键字会让注册直接
 * 报错——所以先清洗：范围约束折进 `description`，校验仍然交给运行时（和走 MCP
 * 时完全一致）。
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** 受支持的标量类型。 */
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])

/**
 * 把长度/范围约束变成人话，塞进 description。
 * @param {any} spec 原始 schema 片段。
 * @returns {string} 说明。
 */
function boundsText(spec) {
  const notes = []
  if (typeof spec.minLength === 'number') notes.push(`最少 ${spec.minLength} 字`)
  if (typeof spec.maxLength === 'number') notes.push(`最多 ${spec.maxLength} 字`)
  if (typeof spec.minimum === 'number') notes.push(`≥ ${spec.minimum}`)
  if (typeof spec.maximum === 'number') notes.push(`≤ ${spec.maximum}`)
  if (typeof spec.minItems === 'number') notes.push(`至少 ${spec.minItems} 项`)
  if (typeof spec.maxItems === 'number') notes.push(`最多 ${spec.maxItems} 项`)
  return notes.join('，')
}

/**
 * 判断一个字面量是否属于某个 JSON Schema 类型。
 * @param {unknown} value 字面量。
 * @param {string | undefined} type 声明类型。
 * @returns {boolean} 是否类型正确。
 */
function matchesType(value, type) {
  if (type === undefined) return value === null || ['string', 'number', 'boolean'].includes(typeof value)
  if (type === 'string') return typeof value === 'string'
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'null') return value === null
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  return false
}

/**
 * 清洗一个 JSON Schema 节点，只留 DSH 支持的子集。
 * @param {any} spec 原始片段。
 * @returns {any} 清洗后的节点。
 */
export function sanitizeJsonSchema(spec) {
  if (!spec || typeof spec !== 'object') return {}
  const out = {}
  const bounds = boundsText(spec)
  const description = [typeof spec.description === 'string' ? spec.description : '', bounds].filter(Boolean).join('；')
  if (description) out.description = description
  if (typeof spec.title === 'string') out.title = spec.title
  if (spec.default !== undefined) out.default = spec.default
  if (Array.isArray(spec.enum) && spec.enum.every((value) => matchesType(value, spec.type))) {
    out.enum = spec.enum
  }
  if (spec.const !== undefined && matchesType(spec.const, spec.type)) {
    out.const = spec.const
  }
  if (Array.isArray(spec.oneOf) && spec.oneOf.length >= 2) {
    out.oneOf = spec.oneOf.map(sanitizeJsonSchema)
    return out
  }
  const type = typeof spec.type === 'string' ? spec.type : undefined
  if (type === 'object') {
    out.type = 'object'
    out.properties = sanitizeProperties(spec.properties ?? {}, Array.isArray(spec.required) ? spec.required : [])
    if (spec.additionalProperties === false) out.additionalProperties = false
    const required = (Array.isArray(spec.required) ? spec.required : []).filter((key) => key in out.properties)
    if (required.length) out.required = required
    return out
  }
  if (type === 'array') {
    out.type = 'array'
    if (spec.items) out.items = sanitizeJsonSchema(spec.items)
    return out
  }
  if (type && SCALAR_TYPES.has(type)) {
    out.type = type
    return out
  }
  // 没有 type 但有 properties：按 object 处理
  if (spec.properties && typeof spec.properties === 'object') {
    out.type = 'object'
    out.properties = sanitizeProperties(spec.properties, Array.isArray(spec.required) ? spec.required : [])
    const required = (Array.isArray(spec.required) ? spec.required : []).filter((key) => key in out.properties)
    if (required.length) out.required = required
    return out
  }
  return out // 空 schema = 任意 JSON
}

/**
 * 清洗属性表。
 * @param {Record<string, any>} properties 属性。
 * @param {string[]} required 必填。
 * @returns {Record<string, any>} 清洗后的属性表。
 */
export function sanitizeProperties(properties, required = []) {
  const out = {}
  for (const [key, value] of Object.entries(properties ?? {})) {
    out[key] = sanitizeJsonSchema(value)
    if (required.includes(key) && !out[key].description) out[key].description = '必填'
  }
  return out
}

/**
 * 把 `GET /tools` 的 inputSchema（或静态表里的）变成可注册的参数对象根。
 * @param {any} inputSchema 原始 inputSchema。
 * @returns {any} object-rooted JSON Schema。
 */
export function toParameterSchema(inputSchema) {
  const cleaned = sanitizeJsonSchema({ type: 'object', ...(inputSchema ?? {}) })
  if (cleaned.type !== 'object') return { type: 'object', properties: {} }
  cleaned.type = 'object'
  cleaned.properties = cleaned.properties ?? {}
  if (cleaned.required && cleaned.required.length === 0) delete cleaned.required
  return cleaned
}

/**
 * 把运行时返回的 `{content:[...]}` 变成 DSH 内容块；图片落成持久附件。
 * @param {{ content: any[], isError?: boolean }} result 运行时结果。
 * @param {{ attachments?: any, dataDir: string, toolName: string, log: any }} context 环境。
 * @returns {Promise<any[]>} 内容块。
 */
export async function toContentBlocks(result, context) {
  const blocks = []
  let imageIndex = 0
  for (const block of result?.content ?? []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image' && typeof block.data === 'string') {
      const bytes = Buffer.from(block.data, 'base64')
      const mediaType = typeof block.mimeType === 'string' ? block.mimeType : 'image/png'
      imageIndex += 1
      const stored = await storeImage(bytes, mediaType, context, imageIndex)
      if (stored.attachment) blocks.push({ type: 'image', attachment: stored.attachment })
      else blocks.push({ type: 'text', text: stored.note })
      continue
    }
    blocks.push({ type: 'text', text: JSON.stringify(block) })
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: result?.isError ? '（工具返回了空结果）' : '（没有内容）' })
  return blocks
}

/**
 * 存一张图：优先附件服务，退回磁盘。
 * @param {Buffer} bytes 字节。
 * @param {string} mediaType MIME。
 * @param {{ attachments?: any, dataDir: string, toolName: string, log: any }} context 环境。
 * @param {number} index 序号。
 * @returns {Promise<{ attachment?: any, note?: string }>} 结果。
 */
async function storeImage(bytes, mediaType, context, index) {
  const attachments = context.attachments
  if (attachments && typeof attachments.saveImage === 'function') {
    try {
      const ref = await attachments.saveImage({
        data: bytes,
        mediaType,
        name: `deepfish-${context.toolName}-${Date.now()}-${index}.png`,
      })
      return { attachment: ref }
    } catch (error) {
      context.log?.warn?.('图片存成附件失败，退回磁盘', error?.message)
    }
  }
  try {
    const dir = join(context.dataDir, 'shots')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `deepfish-${context.toolName}-${Date.now()}-${index}.png`)
    writeFileSync(path, bytes)
    return { note: `（一张图片，${Math.round(bytes.length / 1024)} KB，已存到 ${path}）` }
  } catch (error) {
    return { note: `（一张图片，${Math.round(bytes.length / 1024)} KB；存盘也失败了：${error?.message}）` }
  }
}

/**
 * 把运行时结果里的错误文本合起来。
 * @param {{ content: any[] }} result 结果。
 * @returns {string} 文本。
 */
export function errorTextOf(result) {
  const texts = (result?.content ?? [])
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
  return texts.join('\n') || '工具执行失败'
}

/**
 * 构造一个 DSH 工具定义。
 * @param {{
 *   schema: { name: string, description: string, inputSchema: any },
 *   backend: any,
 *   log: any,
 *   dataDir: string,
 *   getAttachments: () => any,
 *   runtimeHint: () => string,
 *   timeoutMs?: number,
 * }} options 参数。
 * @returns {any} ToolDefinition。
 */
export function buildToolDefinition(options) {
  const { schema, backend, log, dataDir, getAttachments } = options
  const rendered = new WeakMap()
  const definition = {
    name: schema.name,
    description: schema.description,
    parameters: toParameterSchema(schema.inputSchema),
    output: {
      schema: {},
      render: (_args, value) => {
        const cached = value && typeof value === 'object' ? rendered.get(value) : null
        if (cached) return cached
        try {
          return [{ type: 'text', text: JSON.stringify(value) }]
        } catch {
          return [{ type: 'text', text: '（结果无法序列化）' }]
        }
      },
    },
    timeoutMs: options.timeoutMs ?? 180000,
    async execute(args, exec) {
      // 待机时先把桌宠拉起来：ready 检查放在它之后
      if (typeof options.ensure === 'function') {
        try { await options.ensure(schema.name) } catch { /* 拉起失败就按不可用处理 */ }
      }
      if (!backend.ready) throw new Error(`${options.runtimeHint()}（工具 ${schema.name} 现在调不了）`)
      let result
      try {
        result = await backend.call(schema.name, args ?? {}, { signal: exec?.signal })
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        throw new Error(`桌宠没有响应：${error?.message ?? error}`)
      }
      if (result?.isError) throw new Error(errorTextOf(result))
      try {
        const blocks = await toContentBlocks(result, {
          attachments: getAttachments(),
          dataDir,
          toolName: schema.name,
          log,
        })
        if (result && typeof result === 'object') rendered.set(result, blocks)
      } catch (error) {
        log.warn('整理工具结果失败', schema.name, error?.message)
      }
      // 让桌面 UI 同步反应（气泡/显隐/退出）——纯本地，不额外花 token。
      try {
        options.onToolSuccess?.(schema.name, args ?? {}, result)
      } catch (error) {
        log.debug('onToolSuccess 失败', error?.message)
      }
      return result
    },
  }
  return definition
}

/**
 * 注册全部工具。
 * @param {{
 *   ctx: any,
 *   schemas: any[],
 *   backend: any,
 *   log: any,
 *   dataDir: string,
 *   getAttachments: () => any,
 *   runtimeHint: () => string,
 * }} options 参数。
 * @returns {{ disposers: Function[], dispose: Function, registered: string[] }} 注册句柄。
 */
export function registerTools(options) {
  const disposers = []
  const registered = []
  for (const schema of options.schemas) {
    try {
      const definition = buildToolDefinition({ ...options, schema })
      const dispose = options.ctx.tools.register(definition)
      disposers.push(typeof dispose === 'function' ? dispose : () => {})
      registered.push(schema.name)
    } catch (error) {
      options.log.error('注册工具失败', schema.name, error?.message ?? error)
    }
  }
  options.log.info('已注册 DSH 原生工具', registered.length, '/', options.schemas.length, registered.join(','))
  return {
    disposers,
    registered,
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch { /* ignore */ }
      }
    },
  }
}

/**
 * 把运行时的 `GET /tools` 结果和静态表合并（运行时描述优先，静态表兜底）。
 * @param {any[]} liveTools 运行时工具列表。
 * @param {any[]} fallback 静态表。
 * @returns {any[]} 合并后的表。
 */
export function mergeLiveSchemas(liveTools, fallback) {
  if (!Array.isArray(liveTools) || liveTools.length === 0) return fallback
  const byName = new Map(fallback.map((tool) => [tool.name, tool]))
  const merged = []
  for (const live of liveTools) {
    if (!live || typeof live.name !== 'string') continue
    const base = byName.get(live.name)
    merged.push({
      name: live.name,
      description: typeof live.description === 'string' && live.description.trim() ? live.description : base?.description ?? '',
      inputSchema: live.inputSchema && typeof live.inputSchema === 'object' ? live.inputSchema : base?.inputSchema ?? { type: 'object', properties: {} },
    })
  }
  for (const tool of fallback) if (!merged.some((item) => item.name === tool.name)) merged.push(tool)
  return merged
}

/**
 * 比对静态表和运行时表的差异（诊断用）。
 * @param {any[]} liveTools 运行时表。
 * @param {any[]} fallback 静态表。
 * @returns {{ missing: string[], extra: string[], changed: string[] }} 差异。
 */
export function diffSchemas(liveTools, fallback) {
  const live = new Map((liveTools ?? []).map((tool) => [tool.name, tool]))
  const local = new Map((fallback ?? []).map((tool) => [tool.name, tool]))
  const missing = [...local.keys()].filter((name) => !live.has(name))
  const extra = [...live.keys()].filter((name) => !local.has(name))
  const changed = [...local.keys()].filter((name) => {
    const a = live.get(name)
    const b = local.get(name)
    if (!a || !b) return false
    return JSON.stringify(a.inputSchema) !== JSON.stringify(b.inputSchema)
  })
  return { missing, extra, changed }
}
