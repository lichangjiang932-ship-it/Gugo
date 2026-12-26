import fs from 'node:fs'
import { isLocalOwnerUser } from '../adapters/authAccount.js'
import { authenticateRequest } from '../middleware.js'
import {
  browseLocalDirectories,
  createManagedProjectDirectory,
  getLocalFileAccessStatus,
  grantLocalPath,
  resolveAuthorizedLocalPath,
  revokeLocalPath,
  setAllFilesAccess,
  setDefaultOutputDirectory,
} from '../services/localFileAccessService.js'
import { setWorkspaceTrust } from '../services/workspaceTrustService.js'
import {
  configureWorkspaceOnboarding,
  ensureDefaultLocalWorkspace,
  getWorkspaceOnboardingStatus,
} from '../services/workspaceOnboardingService.js'
import { HTML_ARTIFACT_RESPONSE_CSP } from '../../shared/htmlArtifactPolicy.js'
import { readJson } from '../utils.js'
import {
  getReferencedLocalFile,
  getRetainedLocalFile,
  getVerifiedLocalFile,
} from '../services/verifiedLocalFileService.js'
import {
  createLocalHtmlPreviewSession,
  getLocalHtmlPreviewResource,
  revokeLocalHtmlPreviewSession,
} from '../services/localHtmlPreviewService.js'
import { htmlPreviewRemoteImageOrigins } from '../services/htmlPreviewRemoteImagePolicy.js'
import { selectNativeDirectory } from '../services/nativeDirectoryPickerService.js'
import { isLoopbackRequest } from '../utils/loopbackRequest.js'
import { grantTurnDirectory } from '../services/turnDirectoryInteractionService.js'
import { resolveDesktopFileTarget } from '../services/desktopFileTargetService.js'
import { listMentionCandidates } from '../services/mentionCandidatesService.js'
import { handleWorkspaceFileRoute, isWorkspaceFileRoute, workspaceFileContentMatch } from './workspaceFileRoutes.js'

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }

function sendJson(res, status, body) {
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(body))
}

function sendError(res, error) {
  sendJson(res, error?.statusCode || 500, {
    ok: false,
    error: {
      code: error?.code || 'LOCAL_FILE_ACCESS_ERROR',
      message: error?.message || '本地文件访问失败',
      ...(error?.path ? { path: error.path } : {}),
      ...(typeof error?.retryable === 'boolean' ? { retryable: error.retryable } : {}),
      ...(error?.hint ? { hint: error.hint } : {}),
      ...(Array.isArray(error?.locks) ? { locks: error.locks } : {}),
    },
  })
}

function contentDisposition(kind, name) {
  const fallback = String(name || 'file')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/["\\\r\n]/g, '_')
    .slice(0, 120) || 'file'
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name || 'file')}`
}

function parseRange(header, size) {
  const match = String(header || '').match(/^bytes=(\d*)-(\d*)$/)
  if (!match) return null
  let start = match[1] ? Number(match[1]) : null
  let end = match[2] ? Number(match[2]) : null
  if (start == null && end != null) {
    start = Math.max(0, size - end)
    end = size - 1
  } else {
    start = start ?? 0
    end = end == null ? size - 1 : Math.min(end, size - 1)
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return null
  return { start, end }
}

function previewSecurityHeaders(preview, mimeType) {
  if (!preview) return {}
  const headers = { 'X-Frame-Options': 'SAMEORIGIN' }
  if (/^text\/html/i.test(mimeType)) headers['Content-Security-Policy'] = HTML_ARTIFACT_RESPONSE_CSP
  if (/^image\/svg\+xml/i.test(mimeType)) {
    headers['Content-Security-Policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
  }
  return headers
}

function isTrue(value) {
  return ['1', 'true'].includes(String(value || '').trim().toLowerCase())
}

function httpOrigin(raw, label = 'public URL') {
  const url = new URL(String(raw || ''))
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error(`${label} must be an HTTP(S) origin`)
  }
  return url.origin
}

function localPreviewRequestOrigin(req, env = process.env) {
  const configured = String(env.APP_PUBLIC_URL || '').trim()
  if (configured) return httpOrigin(configured, 'APP_PUBLIC_URL')

  let protocol = req.socket?.encrypted ? 'https' : 'http'
  let host = String(req.headers?.host || '').split(',')[0].trim()
  if (isTrue(env.TRUST_PROXY)) {
    const forwardedProtocol = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim()
    const forwardedHost = String(req.headers?.['x-forwarded-host'] || '').split(',')[0].trim()
    if (forwardedProtocol) protocol = forwardedProtocol
    if (forwardedHost) host = forwardedHost
  }
  if (!host) throw new Error('request Host header is required')
  return httpOrigin(`${protocol}://${host}`, 'request origin')
}

function localHtmlPreviewSecurityHeaders(req, mimeType, ticket, { isEntryDocument = false, workspaceFile = false } = {}) {
  if (!/^text\/html/i.test(mimeType)) return workspaceFile ? {
    'Referrer-Policy': 'no-referrer',
    ...(/^(?:image\/svg\+xml|application\/xml|text\/xml)/iu.test(mimeType)
      ? { 'Content-Security-Policy': "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; connect-src 'none'; style-src 'unsafe-inline'; img-src data:" }
      : {}),
  } : {}
  let resourceSource = "'none'"
  try {
    const origin = localPreviewRequestOrigin(req)
    resourceSource = `${origin}/api/local-files/previews/${ticket}/`
  } catch {
    // A browser request always has a valid Host header. Failing closed keeps a
    // malformed proxy request from widening this capability-scoped policy.
  }
  const remoteImageSources = workspaceFile ? '' : htmlPreviewRemoteImageOrigins().join(' ')
  return {
    ...(isEntryDocument ? { 'X-Frame-Options': 'SAMEORIGIN' } : {}),
    ...(workspaceFile ? { 'Referrer-Policy': 'no-referrer' } : {}),
    'Content-Security-Policy': [
      'sandbox',
      ...(isEntryDocument ? ["frame-ancestors 'self'"] : []),
      "default-src 'none'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'none'",
      `img-src data: blob: ${resourceSource}${remoteImageSources ? ` ${remoteImageSources}` : ''}`,
      `media-src data: blob: ${resourceSource}`,
      `font-src data: blob: ${resourceSource}`,
      `style-src 'unsafe-inline' ${resourceSource}`,
      "script-src 'none'",
      "worker-src 'none'",
      "connect-src 'none'",
      `frame-src ${resourceSource}`,
      `manifest-src ${resourceSource}`,
    ].join('; '),
  }
}

function streamLocalFile(res, fullPath, range, fd) {
  const stream = fs.createReadStream(fullPath, typeof fd === 'number' ? { ...range, fd, autoClose: true } : range || undefined)
  if (typeof fd === 'number') res.once('close', () => stream.destroy())
  stream.once('error', (error) => {
    console.error('[localFileAccess] read stream error:', error?.message)
    if (!res.headersSent) return sendError(res, error)
    if (!res.destroyed) res.destroy(error)
  })
  stream.pipe(res)
  return stream
}

function isLocalPreviewResource(req, url) {
  return ['GET', 'HEAD'].includes(req.method)
    && url.pathname.startsWith('/api/local-files/previews/')
}

function serveLocalHtmlPreview(req, res, url) {
  let fd
  let handedOff = false
  try {
    const prefix = '/api/local-files/previews/'
    const remainder = url.pathname.slice(prefix.length)
    const separator = remainder.indexOf('/')
    if (separator <= 0) {
      const error = new Error('网页预览地址无效')
      error.statusCode = 404
      error.code = 'LOCAL_HTML_PREVIEW_URL_INVALID'
      throw error
    }
    const ticket = decodeURIComponent(remainder.slice(0, separator))
    const resourcePath = remainder.slice(separator + 1)
    const file = getLocalHtmlPreviewResource({ ticket, resourcePath, openWorkspaceResource: true })
    fd = file.fd
    if (file.workspaceFile && !isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: { code: 'LOCAL_ONLY', message: 'Workspace preview is local-only' } })
    const securityHeaders = localHtmlPreviewSecurityHeaders(req, file.mimeType, ticket, file)
    if (file.isFrameTarget && !file.isEntryDocument) res.removeHeader('X-Frame-Options')
    if (req.headers['if-none-match'] === file.etag) {
      res.writeHead(304, {
        ETag: file.etag,
        'Cache-Control': 'private, no-cache',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        ...securityHeaders,
      })
      return res.end()
    }
    const requestedRange = req.headers.range
    const range = requestedRange ? parseRange(requestedRange, file.size) : null
    if (requestedRange && !range) {
      res.writeHead(416, {
        'Content-Range': `bytes */${file.size}`,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        ...securityHeaders,
      })
      return res.end()
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': file.mimeType,
      'Content-Length': String(range ? range.end - range.start + 1 : file.size),
      'Content-Disposition': contentDisposition('inline', file.filename),
      'Cache-Control': 'private, no-cache',
      'Accept-Ranges': 'bytes',
      ETag: file.etag,
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${file.size}` } : {}),
      ...securityHeaders,
    })
    if (req.method === 'HEAD' || (typeof fd === 'number' && file.size === 0)) return res.end()
    const stream = streamLocalFile(res, file.fullPath, typeof fd === 'number' ? (range || { start: 0, end: file.size - 1 }) : range, fd)
    handedOff = true
    return stream
  } catch (error) {
    return sendError(res, error)
  } finally {
    if (typeof fd === 'number' && !handedOff) fs.closeSync(fd)
  }
}

function receiptFileMatch(req, url) {
  if (!['GET', 'HEAD'].includes(req.method)) return null
  return url.pathname.match(/^\/api\/local-files\/(verified|retained|referenced)\/([^/]+)\/?$/)
}

function serveReceiptFile(req, res, url, userId, match) {
  const receiptKind = match[1]
  const fileId = decodeURIComponent(match[2])
  const resolver = receiptKind === 'retained'
    ? getRetainedLocalFile
    : receiptKind === 'referenced' ? getReferencedLocalFile : getVerifiedLocalFile
  const file = resolver({
    userId,
    sessionId: url.searchParams.get('sessionId'),
    turnId: url.searchParams.get('turnId'),
    fileId,
  })
  const preview = url.searchParams.get('preview') === '1'
  if (preview && url.searchParams.has('token') && /^text\/html/i.test(file.mimeType)) {
    const error = new Error('本地 HTML 必须通过隔离预览会话打开')
    error.statusCode = 400
    error.code = 'LOCAL_HTML_QUERY_TOKEN_PREVIEW_FORBIDDEN'
    throw error
  }
  const securityHeaders = previewSecurityHeaders(preview, file.mimeType)
  if (req.headers['if-none-match'] === file.etag) {
    res.writeHead(304, { ETag: file.etag, 'Cache-Control': 'private, no-cache', ...securityHeaders })
    return res.end()
  }
  const requestedRange = req.headers.range
  const range = requestedRange ? parseRange(requestedRange, file.size) : null
  if (requestedRange && !range) {
    res.writeHead(416, {
      'Content-Range': `bytes */${file.size}`,
      'Accept-Ranges': 'bytes',
      ...securityHeaders,
    })
    return res.end()
  }
  res.writeHead(range ? 206 : 200, {
    'Content-Type': file.mimeType,
    'Content-Length': String(range ? range.end - range.start + 1 : file.size),
    'Content-Disposition': contentDisposition(preview ? 'inline' : 'attachment', file.filename),
    'Cache-Control': 'private, no-cache',
    'Accept-Ranges': 'bytes',
    ETag: file.etag,
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${file.size}` } : {}),
    ...securityHeaders,
  })
  if (req.method === 'HEAD') return res.end()
  return streamLocalFile(res, file.fullPath, range)
}

async function handleMentionCandidatesRequest(req, res, { userId }) {
  if (!isLoopbackRequest(req)) {
    return sendJson(res, 403, {
      ok: false, error: { code: 'LOCAL_ONLY', message: '工作区文件建议只能从运行服务的本机使用' },
    })
  }
  const body = await readJson(req)
  const result = listMentionCandidates({ userId, rawPath: body.path, limit: body.limit })
  return sendJson(res, 200, { ok: true, ...result })
}

async function handleLocalFileManagement(req, res, { url, userId, cwd, env, nativeDirectoryPicker }) {
  if (isWorkspaceFileRoute(url)) return handleWorkspaceFileRoute(req, res, { url, userId }, { parseRange, contentDisposition })
  if (req.method === 'POST' && url.pathname === '/api/local-files/desktop-target') {
    res.setHeader('Cache-Control', 'no-store')
    if (!isLoopbackRequest(req)) {
      return sendJson(res, 403, { ok: false, error: { code: 'LOCAL_ONLY', message: 'Desktop file actions require the service host.' } })
    }
    const request = await readJson(req)
    const result = resolveDesktopFileTarget({ userId, request, secret: process.env.GUGO_DESKTOP_BRIDGE_SECRET })
    return sendJson(res, 200, { ok: true, ...result })
  }
  const previewRevokeMatch = req.method === 'DELETE'
    ? url.pathname.match(/^\/api\/local-files\/previews\/([^/]+)\/?$/)
    : null
  if (previewRevokeMatch) {
    revokeLocalHtmlPreviewSession({ userId, ticket: decodeURIComponent(previewRevokeMatch[1]) })
    res.writeHead(204)
    return res.end()
  }
  const previewSessionMatch = req.method === 'POST'
    ? url.pathname.match(/^\/api\/local-files\/(verified|retained|referenced)\/([^/]+)\/preview-session\/?$/)
    : null
  if (previewSessionMatch) {
    const previewSession = await createLocalHtmlPreviewSession({
      userId,
      sessionId: url.searchParams.get('sessionId'),
      turnId: url.searchParams.get('turnId'),
      fileId: decodeURIComponent(previewSessionMatch[2]),
      receiptKind: previewSessionMatch[1],
    })
    return sendJson(res, 200, { ok: true, ...previewSession })
  }
  const fileMatch = receiptFileMatch(req, url)
  if (fileMatch) return serveReceiptFile(req, res, url, userId, fileMatch)
  if (req.method === 'GET' && url.pathname === '/api/local-files') {
    const localFiles = isLoopbackRequest(req) && isLocalOwnerUser(userId, env)
      ? ensureDefaultLocalWorkspace({ userId, cwd, env, authorizeLocalOwner: isLocalOwnerUser })
      : {
          ...getLocalFileAccessStatus({ userId }),
          onboarding: getWorkspaceOnboardingStatus({ userId, cwd, env }),
        }
    return sendJson(res, 200, { ok: true, ...localFiles })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/onboarding') {
    if (!isLoopbackRequest(req) || !isLocalOwnerUser(userId, env)) {
      return sendJson(res, 403, {
        ok: false,
        error: {
          code: 'LOCAL_OWNER_ONLY',
          message: 'Workspace onboarding can only be changed by the local owner on the service host.',
        },
      })
    }
    const body = await readJson(req)
    return sendJson(res, 200, {
      ok: true,
      ...configureWorkspaceOnboarding({
        userId, rootPath: body.path, features: body.features,
        approvalMode: body.approvalMode, confirmation: body.confirmation,
        bypassConfirmation: body.bypassConfirmation, cwd, env,
      }),
    })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/grants/turn') {
    const body = await readJson(req)
    const result = grantTurnDirectory({
      userId, sessionId: body.sessionId, turnId: body.turnId, pausedSequence: body.pausedSequence,
      rootPath: body.path, accessMode: body.accessMode, scope: body.scope,
    })
    return sendJson(res, 200, { ok: true, ...result })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/grants') {
    const body = await readJson(req)
    const grant = grantLocalPath({
      userId, rootPath: body.path, accessMode: body.accessMode, scope: body.scope,
    })
    return sendJson(res, 200, { ok: true, grant, ...getLocalFileAccessStatus({ userId }) })
  }
  if (req.method === 'DELETE' && url.pathname.startsWith('/api/local-files/grants/')) {
    const id = decodeURIComponent(url.pathname.slice('/api/local-files/grants/'.length))
    if (!revokeLocalPath({ userId, id })) {
      return sendJson(res, 404, {
        ok: false, error: { code: 'GRANT_NOT_FOUND', message: '授权不存在' },
      })
    }
    return sendJson(res, 200, { ok: true, ...getLocalFileAccessStatus({ userId }) })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/all-access') {
    const body = await readJson(req)
    const status = setAllFilesAccess({
      userId, enabled: !!body.enabled, confirmation: body.confirmation,
    })
    return sendJson(res, 200, { ok: true, ...status })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/workspace-trust') {
    const body = await readJson(req)
    const trusted = body.trusted === true
    let rootPath = body.path
    if (trusted) {
      rootPath = resolveAuthorizedLocalPath({
        userId, rawPath: rootPath, allowWorkspace: true,
      }).fullPath
    }
    const trust = setWorkspaceTrust({
      userId, rootPath, trusted, confirmation: body.confirmation, scope: body.scope,
    })
    return sendJson(res, 200, { ok: true, trust, ...getLocalFileAccessStatus({ userId }) })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/browse-directories') {
    if (!isLoopbackRequest(req)) {
      return sendJson(res, 403, {
        ok: false, error: { code: 'LOCAL_ONLY', message: '目录浏览只能从运行服务的本机使用' },
      })
    }
    const body = await readJson(req)
    const directory = browseLocalDirectories({ userId, rawPath: body.path })
    return sendJson(res, 200, { ok: true, directory })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/mention-candidates') {
    return handleMentionCandidatesRequest(req, res, { userId })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/select-directory') {
    if (!isLoopbackRequest(req)) {
      return sendJson(res, 403, {
        ok: false, error: { code: 'LOCAL_ONLY', message: '系统目录选择器只能从运行服务的本机使用' },
      })
    }
    const body = await readJson(req)
    const selection = await nativeDirectoryPicker({ defaultPath: body.defaultPath }, { env })
    return sendJson(res, 200, { ok: true, ...selection })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/projects') {
    const body = await readJson(req)
    const project = createManagedProjectDirectory({ userId, name: body.name })
    return sendJson(res, 201, { ok: true, project })
  }
  if (req.method === 'POST' && url.pathname === '/api/local-files/default-output-directory') {
    const body = await readJson(req)
    const status = setDefaultOutputDirectory({ userId, rootPath: body.path })
    return sendJson(res, 200, { ok: true, ...status })
  }
  return sendJson(res, 405, {
    ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '不支持的请求' },
  })
}

export async function handleLocalFileAccessRequest(req, res, {
  cwd = process.cwd(),
  env = process.env,
  nativeDirectoryPicker = selectNativeDirectory,
} = {}) {
  const url = new URL(req.url, 'http://localhost')
  if (isLocalPreviewResource(req, url)) return serveLocalHtmlPreview(req, res, url)
  const downloadToken = receiptFileMatch(req, url) || workspaceFileContentMatch(req, url) ? url.searchParams.get('token') : ''
  if (downloadToken && !req.headers.authorization) {
    req.headers.authorization = `Bearer ${downloadToken}`
  }
  const userId = authenticateRequest(req)
  if (!userId) {
    return sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: '请先登录' } })
  }
  try {
    return await handleLocalFileManagement(
      req,
      res,
      { url, userId, cwd, env, nativeDirectoryPicker },
    )
  } catch (error) {
    return sendError(res, error)
  }
}
