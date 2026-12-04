/**
 * Local-owner HTTP routes for active declarative plugin resources and
 * Ed25519-signed remote plugin registries:
 *   GET  /api/plugins/runtime/resources  → active non-executable resource plugins
 *   GET  /api/plugins/registry/catalog   → configured & synced verified remote catalogs
 *   POST /api/plugins/registry/sync      → sync & verify an HTTPS remote catalog
 *   POST /api/plugins/registry/install   → download, digest-verify & install into local package store
 */
import { listActivePluginResources } from '../services/runtimePluginResourceActivation.js'
import {
  installRemoteRegistryPlugin,
  listSyncedRemoteRegistries,
  syncRemotePluginRegistry,
} from '../services/remotePluginRegistryService.js'
import { readJson, sendJson } from '../utils.js'
import { authorizeRuntimeControl } from './pluginRouteAuthorization.js'
import { assertOnlyFields, isPlainObject } from './pluginRouteValidation.js'

const MAX_REGISTRY_BODY_BYTES = 16 * 1024
const SYNC_FIELDS = new Set(['registryUrl'])
const INSTALL_FIELDS = new Set([
  'registryUrl',
  'pluginId',
  'version',
  'expectedPackageDigest',
  'expectedRevision',
  'replace',
])

export function isRemotePluginRegistryRoute(url) {
  return url.pathname === '/api/plugins/runtime/resources'
    || url.pathname === '/api/plugins/registry/catalog'
    || url.pathname === '/api/plugins/registry/sync'
    || url.pathname === '/api/plugins/registry/install'
}

function sendRegistryError(res, error) {
  const malformed = error instanceof SyntaxError
  const status = Number(error?.statusCode) || (malformed || error instanceof TypeError ? 400 : 500)
  return sendJson(res, status, {
    ok: false,
    error: {
      code: error?.statusCode === 413
        ? 'REQUEST_TOO_LARGE'
        : malformed ? 'INVALID_JSON' : error?.code || 'PLUGIN_REGISTRY_ERROR',
      message: status >= 500 ? '远程插件注册表操作失败' : error?.message || '请求无效',
    },
  })
}

export async function handleRemotePluginRegistryRequest(req, res, {
  url,
  env = process.env,
  localPluginPackageService = null,
} = {}) {
  if (!authorizeRuntimeControl(req, res, env)) return undefined
  res.setHeader?.('Cache-Control', 'private, no-store')

  if (url.pathname === '/api/plugins/runtime/resources') {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET' } })
    }
    const type = url.searchParams.get('type') || null
    return sendJson(res, 200, {
      ok: true,
      schemaVersion: 1,
      resources: listActivePluginResources({ type }),
    })
  }

  if (url.pathname === '/api/plugins/registry/catalog') {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET' } })
    }
    return sendJson(res, 200, {
      ok: true,
      schemaVersion: 1,
      ...listSyncedRemoteRegistries({ env }),
    })
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } })
  }

  let body
  try {
    body = await readJson(req, { maxBytes: MAX_REGISTRY_BODY_BYTES })
    if (!isPlainObject(body)) throw new TypeError('request body must be a JSON object')
  } catch (error) {
    return sendRegistryError(res, error)
  }

  if (url.pathname === '/api/plugins/registry/sync') {
    try {
      assertOnlyFields(body, SYNC_FIELDS, 'request body')
      const synced = await syncRemotePluginRegistry({
        registryUrl: body.registryUrl,
        env,
      })
      return sendJson(res, 200, { ok: true, schemaVersion: 1, registry: synced })
    } catch (error) {
      return sendRegistryError(res, error)
    }
  }

  try {
    assertOnlyFields(body, INSTALL_FIELDS, 'request body')
    const result = await installRemoteRegistryPlugin({
      registryUrl: body.registryUrl,
      pluginId: body.pluginId,
      version: body.version,
      expectedPackageDigest: body.expectedPackageDigest,
      expectedRevision: body.expectedRevision,
      replace: Boolean(body.replace),
      env,
      ...(localPluginPackageService?.importLocalPluginPackage
        ? { importPackageFn: localPluginPackageService.importLocalPluginPackage }
        : {}),
    })
    return sendJson(res, 200, { ok: true, schemaVersion: 1, result })
  } catch (error) {
    return sendRegistryError(res, error)
  }
}
