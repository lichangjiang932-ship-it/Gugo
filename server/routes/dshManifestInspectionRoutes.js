import {
  DSH_MANIFEST_JSON_MAX_BYTES,
  inspectDshManifestJson,
} from '../plugins/dsh/manifestInspection.js'
import { sendJson } from '../utils.js'
import { authorizeRuntimeControl } from './pluginRouteAuthorization.js'

export const DSH_MANIFEST_INSPECTION_PATH = '/api/plugins/dsh/inspect-manifest'
// A valid inner JSON document may almost double in size when serialized as
// a string (quotes, backslashes, line breaks). Bound the actual wire bytes
// separately from the decoded manifest. Exotic over-escaping can be rejected.
export const DSH_MANIFEST_REQUEST_MAX_BYTES = 2 * DSH_MANIFEST_JSON_MAX_BYTES + 1024

export function isDshManifestInspectionRoute(url) {
  return url.pathname === DSH_MANIFEST_INSPECTION_PATH
}

function fail(res, status, code) {
  return sendJson(res, status, { ok: false, error: { code } })
}

function tooLarge(res) {
  // Stop processing oversized streams; do not keep an unread request alive.
  res.setHeader?.('Connection', 'close')
  return fail(res, 413, 'REQUEST_TOO_LARGE')
}

async function readBoundedBytes(req) {
  const chunks = []
  let bytes = 0
  // Breaking an ordinary Readable async iterator destroys the request socket.
  // Keep it intact long enough to send the bounded 413 and Connection: close.
  const stream = typeof req.iterator === 'function'
    ? req.iterator({ destroyOnReturn: false }) : req
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > DSH_MANIFEST_REQUEST_MAX_BYTES) return null
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, bytes)
}

/** Confirm the outer envelope consists of one literal field. JSON.parse
 * alone collapses duplicate object keys, which is not the route contract. */
function isSingleFieldEnvelope(raw) {
  const start = /^[ \t\r\n]*\{[ \t\r\n]*"manifest"[ \t\r\n]*:[ \t\r\n]*"/.exec(raw)
  if (!start) return false
  for (let i = start[0].length; i < raw.length; i++) {
    if (raw[i] === '\\') { i++; continue }
    if (raw[i] === '"') return /^[ \t\r\n]*\}[ \t\r\n]*$/.test(raw.slice(i + 1))
  }
  return false
}

export async function handleDshManifestInspectionRequest(req, res, {
  url = new URL(req.url, 'http://localhost'),
  env = process.env,
} = {}) {
  res.setHeader?.('Cache-Control', 'private, no-store')
  if (!authorizeRuntimeControl(req, res, env)) return
  if (req.mobileSessionToken) return fail(res, 403, 'DSH_MANIFEST_LOCAL_SESSION_ONLY')
  if (!isDshManifestInspectionRoute(url)) return fail(res, 404, 'NOT_FOUND')
  if (url.search || url.hash || url.href.includes('?')) return fail(res, 400, 'DSH_MANIFEST_QUERY_INVALID')
  if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED')
  const type = req.headers?.['content-type']
  const encoding = req.headers?.['content-encoding']
  if (typeof type !== 'string' ||
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type.trim()) ||
    (encoding !== undefined && (typeof encoding !== 'string' || encoding.trim().toLowerCase() !== 'identity'))) {
    return fail(res, 415, 'DSH_MANIFEST_CONTENT_TYPE_INVALID')
  }
  const declaredLength = req.headers?.['content-length']
  if (declaredLength !== undefined && Number(declaredLength) > DSH_MANIFEST_REQUEST_MAX_BYTES) {
    return tooLarge(res)
  }
  let body
  let raw
  try {
    const bytes = await readBoundedBytes(req)
    if (!bytes) return tooLarge(res)
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    body = JSON.parse(raw)
  } catch {
    return fail(res, 400, 'INVALID_JSON')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.manifest !== 'string' ||
    Object.keys(body).length !== 1 || !Object.hasOwn(body, 'manifest') || !isSingleFieldEnvelope(raw)) {
    return fail(res, 400, 'DSH_MANIFEST_BODY_INVALID')
  }
  if (Buffer.byteLength(body.manifest, 'utf8') > DSH_MANIFEST_JSON_MAX_BYTES) {
    return fail(res, 413, 'DSH_MANIFEST_TOO_LARGE')
  }
  // No file paths, URLs, source selector, install flag, or authority from the
  // request. Only the submitted JSON text is inspected. Invalid *manifest*
  // syntax is an inspection result, unlike malformed *outer request* syntax.
  const inspection = inspectDshManifestJson(body.manifest, { sourceKind: 'package-manifest' })
  return sendJson(res, 200, { ok: true, schemaVersion: 1, inspection })
}
