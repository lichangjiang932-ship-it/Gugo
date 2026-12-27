import { sendJson } from '../utils.js'
import { listDshPluginCatalog } from '../services/dshPluginCatalogService.js'
import { authorizeRuntimeControl } from './pluginRouteAuthorization.js'

export const DSH_PLUGIN_CATALOG_PATH = '/api/plugins/dsh/catalog'
const QUERY_KEYS = new Set(['q', 'category', 'page'])

export async function handleDshPluginCatalogRequest(req, res, {
  url = new URL(req.url, 'http://localhost'),
  env = process.env,
  listCatalog = listDshPluginCatalog,
} = {}) {
  if (!authorizeRuntimeControl(req, res, env)) return
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
  const seen = new Set()
  for (const key of url.searchParams.keys()) {
    if (!QUERY_KEYS.has(key) || seen.has(key)) return sendJson(res, 400, { ok: false, error: { code: 'DSH_CATALOG_QUERY_INVALID' } })
    seen.add(key)
  }
  const query = url.searchParams.get('q') || ''
  const category = url.searchParams.get('category') || ''
  const rawPage = url.searchParams.get('page') ?? '1'
  if (query.length > 120 || (category && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(category)) ||
      !/^[1-9]\d{0,3}$/.test(rawPage) || Number(rawPage) > 1100) {
    return sendJson(res, 400, { ok: false, error: { code: 'DSH_CATALOG_QUERY_INVALID' } })
  }
  try {
    const catalog = await listCatalog({ env, query, category, page: Number(rawPage) })
    return sendJson(res, 200, { ok: true, ...catalog })
  } catch (error) {
    const code = String(error?.code || '')
    const known = code.startsWith('DSH_CATALOG_')
    const status = known && [400, 403, 413, 502, 504].includes(error?.statusCode) ? error.statusCode : 502
    return sendJson(res, status, { ok: false, error: { code: known ? code : 'DSH_CATALOG_FETCH_FAILED' } })
  }
}
