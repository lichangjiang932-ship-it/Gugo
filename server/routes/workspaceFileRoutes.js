import fs from 'node:fs'
import { readJson } from '../utils.js'
import { isLoopbackRequest } from '../utils/loopbackRequest.js'
import {
  getWorkspaceFileTicket,
  openWorkspaceFile,
  openWorkspaceFileContent,
  searchWorkspaceFiles,
} from '../adapters/workspaceFileBrowser.js'
import { createLocalHtmlPreviewSession } from '../services/localHtmlPreviewService.js'

const FILE_URL = /^\/api\/local-files\/workspace-file\/([A-Za-z0-9_-]{32})$/u
const HTML_SESSION_URL = /^\/api\/local-files\/workspace-file\/([A-Za-z0-9_-]{32})\/preview-session$/u
const ROOT = '/api/local-files/'
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }

function sendJson(res, status, body) {
  res.writeHead(status, JSON_HEADERS)
  return res.end(JSON.stringify(body))
}

export function workspaceFileContentMatch(req, url) {
  return ['GET', 'HEAD'].includes(req.method) ? url.pathname.match(FILE_URL) : null
}

export function isWorkspaceFileRoute(url) {
  return [ROOT + 'workspace-open', ROOT + 'workspace-search'].includes(url.pathname)
    || url.pathname.startsWith(ROOT + 'workspace-file/')
}

function safeInlineMime(mimeType) {
  return /^(?:application\/pdf(?:;|$)|image\/|audio\/|video\/)/u.test(mimeType)
}

function safeHeaders(file, preview, contentDisposition) {
  const safeInline = preview && safeInlineMime(file.mimeType)
  const activeText = /^(?:text\/html|text\/javascript|application\/xml)/iu.test(file.mimeType)
  const filename = file.filename
  return {
    'Content-Type': activeText && preview ? 'text/plain; charset=utf-8' : file.mimeType,
    'Content-Disposition': contentDisposition(safeInline ? 'inline' : 'attachment', filename),
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'Accept-Ranges': 'bytes',
    ETag: file.etag,
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    ...(file.mimeType === 'image/svg+xml' || activeText
      ? { 'Content-Security-Policy': "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; connect-src 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:" }
      : {}),
  }
}

function serveWorkspaceFile(req, res, { userId, ticket, url }, { parseRange, contentDisposition }) {
  const file = openWorkspaceFileContent({ userId, ticket })
  let handedOff = false
  try {
    const preview = url.searchParams.get('preview') === '1'
    if (preview && /^text\/html/iu.test(file.mimeType) && url.searchParams.has('token')) {
      return sendJson(res, 400, { ok: false, error: { code: 'WORKSPACE_HTML_SESSION_REQUIRED', message: 'Open HTML through its isolated preview session' } })
    }
    if (preview && file.previewUnavailable) {
      return sendJson(res, 413, { ok: false, error: { code: 'WORKSPACE_FILE_PREVIEW_TOO_LARGE', message: 'File exceeds the preview limit; download the original' } })
    }
    const headers = safeHeaders(file, preview, contentDisposition)
    const requestedRange = req.headers.range
    const range = requestedRange ? parseRange(requestedRange, file.size) : null
    if (requestedRange && !range) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + file.size })
      return res.end()
    }
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'Content-Length': String(range ? range.end - range.start + 1 : file.size),
      ...(range ? { 'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + file.size } : {}),
    })
    if (req.method === 'HEAD' || file.size === 0) return res.end()
    const stream = fs.createReadStream(file.fullPath, { fd: file.fd, autoClose: true, ...(range || { start: 0, end: file.size - 1 }) })
    handedOff = true
    stream.once('error', (error) => res.destroy(error))
    res.once('close', () => stream.destroy())
    stream.pipe(res)
    return stream
  } finally {
    if (!handedOff) fs.closeSync(file.fd)
  }
}

async function handleSearch(req, res, userId) {
  const body = await readJson(req)
  const controller = new AbortController()
  const abort = () => controller.abort()
  res.once('close', abort)
  try {
    const result = await searchWorkspaceFiles({ userId, workspacePath: body.workspacePath, query: body.query, limit: body.limit, signal: controller.signal })
    if (!controller.signal.aborted) return sendJson(res, 200, { ok: true, ...result })
  } finally {
    res.removeListener('close', abort)
  }
}

export async function handleWorkspaceFileRoute(req, res, { url, userId }, helpers) {
  if (!isLoopbackRequest(req)) {
    return sendJson(res, 403, { ok: false, error: { code: 'LOCAL_ONLY', message: 'Workspace files can only be opened on the service host' } })
  }
  const match = workspaceFileContentMatch(req, url)
  if (match) return serveWorkspaceFile(req, res, { userId, ticket: match[1], url }, helpers)
  if (req.method === 'POST' && url.pathname === ROOT + 'workspace-search') return handleSearch(req, res, userId)
  if (req.method === 'POST' && url.pathname === ROOT + 'workspace-open') {
    const body = await readJson(req)
    const file = openWorkspaceFile({ userId, workspacePath: body.workspacePath, rawPath: body.path })
    return sendJson(res, 200, { ok: true, file })
  }
  const htmlSession = req.method === 'POST' ? url.pathname.match(HTML_SESSION_URL) : null
  if (htmlSession) {
    const file = getWorkspaceFileTicket({ userId, ticket: htmlSession[1] })
    const preview = await createLocalHtmlPreviewSession({ userId, workspaceFile: file })
    return sendJson(res, 200, { ok: true, ...preview })
  }
  return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported workspace file request' } })
}
