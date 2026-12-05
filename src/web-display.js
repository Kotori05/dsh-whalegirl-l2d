import { request } from 'node:http'
import { pipeline } from 'node:stream/promises'

export const WEB_DISPLAY_PATH = '/deepfish/view/'
const UI_FILES = new Set([
  'index.html', 'app.js', 'layout.js', 'style.css', 'web-character.js', 'context-menu.js',
  'mochi-character.js', 'mochi-runtime.js',
])
const PAGE_ROUTES = new Map([
  ['pet/config', 'GET'], ['pet/ui-events', 'GET'], ['pet/input', 'POST'], ['pet/model/info', 'GET'],
])
const MODEL_ASSET = /^pet\/model\/[^?]+\.(?:json|moc3|png|jpe?g|webp|wav|ogg|mp3)$/i

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readPayload(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('JSON required')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 8192) throw new Error('Body too large')
    chunks.push(chunk)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Object required')
  return value
}

/** A DSH-authenticated, same-origin surface. The loopback credentials stay on the Host. */
export function registerWebDisplay({ web, connection, server, getState, setPresentation, quitEmbedded, importModel }) {
  return web.register({
    kind: 'prefix',
    path: WEB_DISPLAY_PATH.slice(0, -1),
    async handler(req, res) {
      const rejection = connection.requestRejection(req)
      if (rejection) return json(res, rejection, { error: 'Authentication required' })
      const url = new URL(req.url, 'http://localhost')
      const path = url.pathname.slice(WEB_DISPLAY_PATH.length)
      const method = req.method
      // Reject cross-site writes as well as unauthenticated requests; no CORS routes are exposed.
      if (method === 'POST' && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
        return json(res, 403, { error: 'Same-origin request required' })
      }
      try {
        if (path === 'state' && method === 'GET') return json(res, 200, await getState(url.searchParams.get('client'), url.searchParams.get('active') === '1'))
        if (path === 'presentation' && method === 'POST') {
          const result = await setPresentation(await readPayload(req))
          return json(res, result.ok ? 200 : 409, result)
        }
        if (path === 'quit' && method === 'POST') {
          const { client } = await readPayload(req)
          const result = await quitEmbedded(client)
          return json(res, result.ok ? 200 : 409, result)
        }
        if (path === 'settings' && method === 'POST') {
          const ok = await server.onControl(await readPayload(req))
          return json(res, ok === false ? 409 : 200, { ok: ok !== false })
        }
        if (path === 'model/import' && method === 'POST' && importModel) {
          const result = await importModel(req)
          return json(res, result.status, result.body)
        }
        const asset = UI_FILES.has(path) && method === 'GET'
        const modelResource = method === 'GET' && MODEL_ASSET.test(path)
        if (!asset && !modelResource && PAGE_ROUTES.get(path) !== method) return json(res, 404, { error: 'Not found' })
        if (!server.port) return json(res, 503, { error: 'DeepFish is starting' })
        const upstreamUrl = new URL(asset ? `${server.uiPrefix}/${path}` : `/${path}`, server.baseUrl)
        if (!asset) upstreamUrl.searchParams.set('ticket', server.browserTicket)
        if (path === 'pet/ui-events') upstreamUrl.searchParams.set('since', String(Number(url.searchParams.get('since')) || 0))
        const revision = url.searchParams.get('revision')
        if (modelResource && revision !== null) upstreamUrl.searchParams.set('revision', revision)
        const body = method === 'POST' ? JSON.stringify(await readPayload(req)) : undefined
        await new Promise((resolve, reject) => {
          const upstream = request(upstreamUrl, {
            method,
            headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {},
          }, (reply) => {
            res.writeHead(reply.statusCode ?? 502, {
              'content-type': reply.headers['content-type'] ?? 'application/octet-stream',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer',
              ...(path === 'index.html' ? { 'content-security-policy': "frame-ancestors 'self'" } : {}),
            })
            void pipeline(reply, res).then(resolve, reject)
          })
          upstream.once('error', reject)
          res.once('close', () => upstream.destroy())
          upstream.end(body)
        })
      } catch (error) {
        if (!res.headersSent && !res.destroyed) json(res, error instanceof SyntaxError || /JSON required|Body too large|Object required/.test(error.message) ? 400 : 503, { error: 'DeepFish request failed' })
        else if (!res.destroyed) res.destroy()
      }
    },
  })
}
