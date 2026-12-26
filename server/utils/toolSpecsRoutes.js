import { authenticateRequest } from '../middleware.js'
import { resolveSpecsForMode } from '../services/toolSchemaCatalogHost.js'

export function handleToolSpecsRequest(req, res) {
  if (req.method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: '仅支持 GET' }))
    return
  }
  try {
    const url = new URL(req.url, 'http://localhost')
    const mode = url.searchParams.get('mode') || 'chat'
    const userId = authenticateRequest(req)
    const specs = resolveSpecsForMode(mode, { userId })
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: true, mode, specs }))
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: error?.message || String(error) }))
  }
}
