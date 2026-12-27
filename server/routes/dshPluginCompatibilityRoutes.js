import { readJson, sendJson } from '../utils.js'
import {
  enableDshFixture, getDshPluginCompatibility, uninstallDshFixture,
} from '../services/dshPluginCompatibilityService.js'
import { authorizeRuntimeControl } from './pluginRouteAuthorization.js'
import { isPlainObject } from './pluginRouteValidation.js'

const COMPATIBILITY_PATH = '/api/plugins/dsh/compatibility'
const ENABLE_PATH = '/api/plugins/dsh/fixture/enable'
const UNINSTALL_PATH = '/api/plugins/dsh/fixture/uninstall'
const BODY_LIMIT = 1024

export function isDshPluginCompatibilityRoute(url) {
  return [COMPATIBILITY_PATH, ENABLE_PATH, UNINSTALL_PATH].includes(url.pathname)
}

function fail(res, status, code) {
  return sendJson(res, status, { ok: false, error: { code } })
}

export async function handleDshPluginCompatibilityRequest(req, res, {
  url = new URL(req.url, 'http://localhost'),
  env = process.env,
} = {}) {
  const ownerId = authorizeRuntimeControl(req, res, env)
  if (!ownerId) return
  res.setHeader?.('Cache-Control', 'private, no-store')
  if (url.search) return fail(res, 400, 'DSH_COMPATIBILITY_QUERY_INVALID')
  if (url.pathname === COMPATIBILITY_PATH) {
    if (req.method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED')
    return sendJson(res, 200, getDshPluginCompatibility(ownerId))
  }
  if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED')
  // A linked mobile token, even for the owner on loopback via a local proxy,
  // cannot opt in or out of executing an additional server-side tool.
  if (req.mobileSessionToken) return fail(res, 403, 'DSH_COMPATIBILITY_LOCAL_SESSION_ONLY')
  try {
    const body = await readJson(req, { maxBytes: BODY_LIMIT })
    if (!isPlainObject(body) || Object.keys(body).length !== 0) {
      return fail(res, 400, 'DSH_COMPATIBILITY_BODY_INVALID')
    }
  } catch (error) {
    return error?.statusCode === 413
      ? fail(res, 413, 'REQUEST_TOO_LARGE')
      : fail(res, 400, 'INVALID_JSON')
  }
  if (url.pathname === ENABLE_PATH) return sendJson(res, 200, enableDshFixture(ownerId))
  if (url.pathname === UNINSTALL_PATH) return sendJson(res, 200, uninstallDshFixture(ownerId))
  return fail(res, 404, 'NOT_FOUND')
}