#!/usr/bin/env node
/**
 * 起一个「零 exe」的桌宠页面，保持运行，方便用浏览器实际看一眼。
 *
 * 用法：
 *   node tests/smoke/serve-web-pet.mjs [--seconds 60]
 * 输出：
 *   一行 URL（可直接贴进浏览器），以及一个 JSON 行 { url, token }。
 *
 * 它跑的就是插件的真实装配路径（假 Cordis 上下文），只是不退出。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../index.js'

const arg = (name, fallback) => {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const seconds = Number(arg('--seconds', '0')) || 0

const home = mkdtempSync(join(tmpdir(), 'deepfish-serve-'))
process.env.DSH_HOME = home

const ctx = {
  handlers: new Map(),
  on(event, handler) {
    ctx.handlers.set(event, handler)
    return () => ctx.handlers.delete(event)
  },
  effect(execute) {
    const dispose = execute()
    ctx.effects ??= []
    ctx.effects.push(dispose)
    return () => dispose?.()
  },
  effects: [],
  get: () => undefined,
  tools: {
    registered: [],
    register(definition) {
      ctx.tools.registered.push(definition)
      return () => {
        const index = ctx.tools.registered.indexOf(definition)
        if (index >= 0) ctx.tools.registered.splice(index, 1)
      }
    },
  },
}

apply(ctx, {
  autoStart: true,
  autoMigrate: false,
  autoInstallElectron: false, // 本机 Electron 起不来，强制走浏览器显示
  displayMode: 'browser',
  runtimeMode: 'web',
  runtimeDir: process.env.DEEPFISH_RUNTIME_DIR ?? '',
  startHidden: false,
  showOnAgentStart: false,
})

/** 等地址出来。 */
async function main() {
  const started = Date.now()
  let supervisor
  while (Date.now() - started < 20000) {
    supervisor = globalThis.__deepfish?.supervisor
    if (supervisor?.state?.browserUrl) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const url = supervisor?.state?.browserUrl
  if (!url) {
    console.error('没有拿到浏览器地址')
    shutdown(1)
  }
  console.log(url)
  console.log(JSON.stringify({ url, toolCount: ctx.tools.registered.length }))
  // 说一句话，方便肉眼看气泡
  const say = ctx.tools.registered.find((definition) => definition.name === 'say')
  await say?.execute({ text: '我用纯 JS 跑的，没有 exe。' }, {})
  if (seconds > 0) {
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
    shutdown(0)
  }
}

main()
/** 退出前把自己的临时 HOME 删掉，别留垃圾。 */
function shutdown(code) {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch { /* ignore */ }
  process.exit(code)
}
process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
