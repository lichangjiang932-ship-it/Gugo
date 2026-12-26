import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { localPreviewReferences, parsePreviewReferences } from './htmlPreviewReferences.js'
import { resolveAuthorizedLocalPath } from './localFileAccessService.js'
import { openWorkspacePathContent, resolveWorkspaceFilePath } from '../adapters/workspaceFileBrowser.js'
import { validateLocalHtmlDelivery } from './localHtmlDeliveryValidation.js'
import {
  getReferencedLocalFile,
  getRetainedLocalFile,
  getVerifiedLocalFile,
  localFileMimeType,
} from './verifiedLocalFileService.js'
import { MAX_PREVIEW_HTML_BYTES, previewScope, sweepExpired } from './htmlPreviewSessionCache.js'

const SESSION_TTL_MS = 30 * 60 * 1_000
const SESSION_MAX_AGE_MS = 2 * 60 * 60 * 1_000
const MAX_ACTIVE_SESSIONS = 256
const RETAINED_MAX_TEXT_DEPENDENCY_BYTES = 8 * 1024 * 1024
const RETAINED_MAX_RESOURCE_COUNT = 2_000
const TEXT_DEPENDENCY_EXTENSIONS = new Set(['.css', '.js', '.mjs', '.cjs', '.htm', '.html'])
const HTML_EXTENSIONS = new Set(['.htm', '.html'])
const previewSessions = previewScope('local', MAX_ACTIVE_SESSIONS)

function serviceError(message, statusCode, code) {
  const error = new Error(message)
  error.statusCode = statusCode
  error.code = code
  return error
}

function insideDirectory(rootPath, targetPath, strict = false) {
  if (strict) {
    const root = path.normalize(rootPath)
    const target = path.normalize(targetPath)
    return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
  }
  const relative = path.relative(rootPath, targetPath)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function normalizedPathKey(value, strict = false) {
  const normalized = path.normalize(String(value || ''))
  return process.platform === 'win32' && !strict ? normalized.toLowerCase() : normalized
}

function stripQueryAndFragment(value) {
  const text = String(value || '').trim()
  const marker = text.search(/[?#]/)
  return marker >= 0 ? text.slice(0, marker) : text
}

function cssReferences(source) {
  const clean = String(source || '').replace(/\/\*[\s\S]*?\*\//g, '')
  const references = []
  for (const match of clean.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)'";]+))\s*\)/gi)) {
    references.push({ value: match[1] ?? match[2] ?? match[3], kind: 'resource' })
  }
  for (const match of clean.matchAll(/@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s)'";]+))(?:\s*\))?/gi)) {
    references.push({ value: match[1] ?? match[2] ?? match[3], kind: 'style' })
  }
  return references
}

export function scriptReferences(source) {
  const references = []
  const patterns = [
    [/\b(?:import\s+(?:[^"'();]*?\s+from\s+)?|export\s+[^"'();]*?\s+from\s+)["']([^"']+)["']/gi, 'script'],
    [/\bimport\s*\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`$]*)`)/gi, 'script'],
    [/\bnew\s+URL\s*\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`$]*)`)\s*,\s*import\.meta\.url\b/gi, 'resource'],
    [/\bfetch\s*\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`$]*)`)/gi, 'resource'],
    [/\bnew\s+(?:Worker|SharedWorker)\s*\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`$]*)`)/gi, 'script'],
    // JS-driven media galleries declare filenames in array literals and
    // assign them later from variables; static property scans cannot see the
    // files, so collect bare media strings following an array open or comma.
    [/(?:[[,])\s*["']([^"'\s]+\.(?:avif|bmp|gif|jpe?g|png|svg|webp))["']/gi, 'image'],
  ]
  for (const [pattern, kind] of patterns) {
    for (const match of String(source || '').matchAll(pattern)) {
      references.push({ value: match.slice(1).find((candidate) => candidate !== undefined), kind })
    }
  }
  return references
}

function htmlReferences(source) {
  let document
  try {
    document = parsePreviewReferences(source)
  } catch {
    return []
  }
  return localPreviewReferences(document, cssReferences, scriptReferences)
}

function retainedResourceKind(referenceKind, filePath) {
  const extension = path.extname(filePath).toLowerCase()
  if (referenceKind === 'style' || extension === '.css') return 'style'
  if (referenceKind === 'script' || ['.js', '.mjs', '.cjs'].includes(extension)) return 'script'
  if (referenceKind === 'html' || HTML_EXTENSIONS.has(extension)) return 'html'
  if (referenceKind === 'image') return 'image'
  return 'resource'
}

function retainedLocalReference(ownerPath, rawValue, rootPath) {
  const value = String(rawValue || '').trim()
  if (!value || value.startsWith('#') || /^(?:data|blob|about|mailto|tel):/i.test(value)) return null
  if (/^(?:https?:)?\/\//i.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null
  if (value.startsWith('/') || value.startsWith('\\') || value.includes('\\')) return null
  const withoutSuffix = stripQueryAndFragment(value)
  if (!withoutSuffix) return null
  let decoded
  try {
    decoded = decodeURIComponent(withoutSuffix)
  } catch {
    return null
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null
  const candidatePath = path.resolve(path.dirname(ownerPath), ...decoded.split('/'))
  return insideDirectory(rootPath, candidatePath) ? candidatePath : null
}

function authorizedRetainedResource({ userId, rootPath, ownerPath, reference }) {
  const candidatePath = retainedLocalReference(ownerPath, reference.value, rootPath)
  if (!candidatePath) return null
  try {
    const authorized = resolveAuthorizedLocalPath({
      userId,
      rawPath: candidatePath,
      write: false,
      allowWorkspace: true,
    })
    const fullPath = fs.realpathSync(authorized.fullPath)
    const stat = fs.statSync(fullPath)
    if (!insideDirectory(rootPath, fullPath) || !stat.isFile()) return null
    return {
      path: fullPath,
      requestPath: candidatePath,
      kind: retainedResourceKind(reference.kind, fullPath),
      size: stat.size,
    }
  } catch {
    return null
  }
}

function retainedDependencyReferences({ userId, rootPath, resource }) {
  if (!TEXT_DEPENDENCY_EXTENSIONS.has(path.extname(resource.path).toLowerCase())) return []
  if (resource.size > RETAINED_MAX_TEXT_DEPENDENCY_BYTES) return []
  let source
  try {
    const authorized = resolveAuthorizedLocalPath({
      userId,
      rawPath: resource.path,
      write: false,
      allowWorkspace: true,
    })
    const readPath = fs.realpathSync(authorized.fullPath)
    if (!insideDirectory(rootPath, readPath)
      || normalizedPathKey(readPath) !== normalizedPathKey(resource.path)) return []
    const currentStat = fs.statSync(readPath)
    if (!currentStat.isFile() || currentStat.size > RETAINED_MAX_TEXT_DEPENDENCY_BYTES) return []
    source = fs.readFileSync(readPath, 'utf8')
  } catch {
    return []
  }
  if (resource.kind === 'style') return cssReferences(source)
  if (resource.kind === 'script') return scriptReferences(source)
  if (resource.kind === 'html') return htmlReferences(source)
  return []
}

function checkEntrySize(size) {
  if (size > MAX_PREVIEW_HTML_BYTES) {
    throw serviceError('网页预览文件过大', 422, 'LOCAL_HTML_PREVIEW_ENTRY_TOO_LARGE')
  }
}

function collectRetainedHtmlDelivery({ userId, filePath }) {
  const authorizedEntry = resolveAuthorizedLocalPath({
    userId,
    rawPath: filePath,
    write: false,
    allowWorkspace: true,
  })
  const entryPath = fs.realpathSync(authorizedEntry.fullPath)
  const entryStat = fs.statSync(entryPath)
  if (!entryStat.isFile()) throw serviceError('网页预览入口不是文件', 400, 'LOCAL_HTML_PREVIEW_ENTRY_NOT_FILE')
  checkEntrySize(entryStat.size)
  const rootPath = fs.realpathSync(path.dirname(entryPath))
  const source = fs.readFileSync(entryPath, 'utf8')
  const queue = htmlReferences(source)
    .slice(0, RETAINED_MAX_RESOURCE_COUNT)
    .map((reference) => ({ ...reference, ownerPath: entryPath }))
  const resources = []
  const seenRequests = new Set()
  const expandedCanonicalPaths = new Set()
  let cursor = 0
  while (cursor < queue.length && cursor < RETAINED_MAX_RESOURCE_COUNT) {
    const item = queue[cursor]
    cursor += 1
    const resource = authorizedRetainedResource({
      userId,
      rootPath,
      ownerPath: item.ownerPath,
      reference: item,
    })
    if (!resource) continue
    const requestKey = `${resource.kind}\0${normalizedPathKey(resource.requestPath)}`
    if (!seenRequests.has(requestKey)) {
      seenRequests.add(requestKey)
      resources.push(resource)
    }
    const canonicalKey = `${resource.kind}\0${normalizedPathKey(resource.path)}`
    if (expandedCanonicalPaths.has(canonicalKey)) continue
    expandedCanonicalPaths.add(canonicalKey)
    for (const reference of retainedDependencyReferences({ userId, rootPath, resource })) {
      if (queue.length >= RETAINED_MAX_RESOURCE_COUNT) break
      queue.push({ ...reference, ownerPath: resource.path })
    }
  }
  return { ok: true, filePath: entryPath, resources }
}

function workspacePreviewReadPath(userId, workspaceRoot, candidatePath) {
  const resolved = resolveWorkspaceFilePath({ userId, workspacePath: workspaceRoot, rawPath: candidatePath })
  if (normalizedPathKey(resolved.root, true) !== normalizedPathKey(workspaceRoot, true)) {
    throw serviceError('Workspace preview root changed', 403, 'PATH_NOT_AUTHORIZED')
  }
  return resolved.fullPath
}

async function resolveHtmlPreviewDelivery({ userId, file, receiptKind, workspaceRoot = '' }) {
  const validationOptions = {
    filePath: file.fullPath,
    decodeImages: false,
    resolveReadPath: (candidatePath) => workspaceRoot
      ? workspacePreviewReadPath(userId, workspaceRoot, candidatePath)
      : resolveAuthorizedLocalPath({ userId, rawPath: candidatePath, write: false, allowWorkspace: true }).fullPath,
  }
  if (receiptKind !== 'retained') return validateLocalHtmlDelivery(validationOptions)
  try {
    return await validateLocalHtmlDelivery(validationOptions)
  } catch (error) {
    if (error?.htmlDeliveryValidationFailure !== true && error?.code !== 'PATH_NOT_AUTHORIZED') throw error
    return collectRetainedHtmlDelivery({ userId, filePath: file.fullPath })
  }
}

export async function createLocalHtmlPreviewSession({
  userId,
  sessionId,
  turnId,
  fileId,
  receiptKind = 'verified',
  workspaceFile = null,
  now = Date.now,
} = {}) {
  const getReceiptFile = receiptKind === 'retained'
    ? getRetainedLocalFile
    : receiptKind === 'referenced' ? getReferencedLocalFile : getVerifiedLocalFile
  const file = workspaceFile || getReceiptFile({ userId, sessionId, turnId, fileId })
  const workspaceRoot = workspaceFile ? workspaceFile.root : ''
  if (!/^text\/html(?:;|$)/i.test(file.mimeType)) {
    throw serviceError('只有 HTML 文件可以创建网页预览', 400, 'LOCAL_HTML_PREVIEW_TYPE_REQUIRED')
  }

  checkEntrySize(file.size)
  const delivery = await resolveHtmlPreviewDelivery({ userId, file, receiptKind, workspaceRoot })

  const issuedAt = now()
  const ticket = randomBytes(24).toString('base64url')
  const strict = Boolean(workspaceRoot)
  const canonical = strict ? fs.realpathSync.native : fs.realpathSync
  const entryPath = canonical(delivery.filePath)
  checkEntrySize(fs.statSync(entryPath).size)
  const entryCanonicalKey = normalizedPathKey(entryPath, strict)
  const rootPath = canonical(path.dirname(entryPath))
  const allowedRequestPaths = new Set([
    normalizedPathKey(entryPath, strict),
    ...delivery.resources.map((resource) => normalizedPathKey(resource.requestPath || resource.path, strict)),
  ])
  const allowedCanonicalPaths = new Set([
    entryCanonicalKey,
    ...delivery.resources.map((resource) => normalizedPathKey(strict ? canonical(resource.path) : resource.path, strict)),
  ])
  const frameTargetCanonicalPaths = new Set(delivery.resources
    .filter((resource) => resource.kind === 'html')
    .map((resource) => normalizedPathKey(strict ? canonical(resource.path) : resource.path, strict)))
  const maxExpiresAt = issuedAt + SESSION_MAX_AGE_MS
  const stored = previewSessions.set(ticket, {
    userId,
    rootPath,
    ...(workspaceRoot ? { workspaceRoot } : {}),
    entryCanonicalKey,
    frameTargetCanonicalPaths,
    allowedRequestPaths,
    allowedCanonicalPaths,
    issuedAt,
    expiresAt: Math.min(issuedAt + SESSION_TTL_MS, maxExpiresAt),
    maxExpiresAt,
  })
  if (!stored) {
    throw serviceError('网页预览文件过大', 422, 'LOCAL_HTML_PREVIEW_ENTRY_TOO_LARGE')
  }

  return {
    ticket,
    expiresAt: Math.min(issuedAt + SESSION_TTL_MS, maxExpiresAt),
    url: `/api/local-files/previews/${ticket}/${encodeURIComponent(path.basename(entryPath))}`,
  }
}

export function getLocalHtmlPreviewResource({ ticket, resourcePath, now = Date.now, openWorkspaceResource = false } = {}) {
  const checkedAt = now()
  sweepExpired(checkedAt)
  const session = previewSessions.get(String(ticket || ''))
  const strict = Boolean(session?.workspaceRoot)
  if (!session) throw serviceError('网页预览已过期，请重新打开文件', 404, 'LOCAL_HTML_PREVIEW_EXPIRED')

  let decodedPath
  try {
    decodedPath = String(resourcePath || '')
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join(path.sep)
  } catch {
    throw serviceError('网页资源路径无效', 400, 'LOCAL_HTML_PREVIEW_PATH_INVALID')
  }
  if (!decodedPath || decodedPath.includes('\0')) {
    throw serviceError('网页资源路径无效', 400, 'LOCAL_HTML_PREVIEW_PATH_INVALID')
  }

  const candidatePath = path.resolve(session.rootPath, decodedPath)
  if (!insideDirectory(session.rootPath, candidatePath)) {
    throw serviceError('网页资源不能超出 HTML 所在目录', 403, 'LOCAL_HTML_PREVIEW_PATH_OUTSIDE_ROOT')
  }
  if (!session.allowedRequestPaths.has(normalizedPathKey(candidatePath, strict))) {
    throw serviceError('网页资源未在 HTML 中声明', 403, 'LOCAL_HTML_PREVIEW_RESOURCE_NOT_DECLARED')
  }

  // Re-check the user's current grant for every resource. Revoking a path or
  // all-files access therefore invalidates an already-issued preview ticket.
  const authorized = session.workspaceRoot
    ? { fullPath: workspacePreviewReadPath(session.userId, session.workspaceRoot, candidatePath) }
    : resolveAuthorizedLocalPath({ userId: session.userId, rawPath: candidatePath, write: false, allowWorkspace: true })
  let fullPath
  let stat
  try {
    fullPath = strict ? fs.realpathSync.native(authorized.fullPath) : fs.realpathSync(authorized.fullPath)
    stat = fs.statSync(fullPath)
  } catch {
    throw serviceError('网页资源不存在或无法读取', 404, 'LOCAL_HTML_PREVIEW_RESOURCE_MISSING')
  }
  if (!insideDirectory(session.rootPath, fullPath, strict)) {
    throw serviceError('网页资源不能通过链接跳出 HTML 所在目录', 403, 'LOCAL_HTML_PREVIEW_SYMLINK_OUTSIDE_ROOT')
  }
  if (!session.allowedCanonicalPaths.has(normalizedPathKey(fullPath, strict))) {
    throw serviceError('网页资源未在 HTML 中声明', 403, 'LOCAL_HTML_PREVIEW_RESOURCE_NOT_DECLARED')
  }
  if (!stat.isFile()) throw serviceError('网页资源不是文件', 404, 'LOCAL_HTML_PREVIEW_RESOURCE_NOT_FILE')

  const filename = path.basename(fullPath)
  const canonicalKey = normalizedPathKey(fullPath, strict)
  if (canonicalKey === session.entryCanonicalKey) checkEntrySize(stat.size)
  const opened = strict && openWorkspaceResource ? openWorkspacePathContent({
    userId: session.userId, workspacePath: session.workspaceRoot, rawPath: candidatePath, expectedPath: fullPath,
  }) : null
  if (opened && canonicalKey === session.entryCanonicalKey && Number(opened.stat.size) > MAX_PREVIEW_HTML_BYTES) {
    fs.closeSync(opened.fd)
    checkEntrySize(Number(opened.stat.size))
  }
  previewSessions.touch(ticket, checkedAt, SESSION_TTL_MS)
  return {
    fullPath,
    filename,
    mimeType: localFileMimeType(filename),
    size: opened ? Number(opened.stat.size) : stat.size,
    etag: `"local-preview-${ticket}-${opened ? opened.stat.size : stat.size}-${opened ? opened.stat.mtimeNs : Math.floor(stat.mtimeMs)}"`,
    ...(opened ? { fd: opened.fd } : {}),
    workspaceFile: Boolean(session.workspaceRoot),
    isEntryDocument: canonicalKey === session.entryCanonicalKey,
    isFrameTarget: session.frameTargetCanonicalPaths.has(canonicalKey),
  }
}

export function isLocalHtmlPreviewTicketActive(ticket, { now = Date.now } = {}) {
  sweepExpired(now())
  return previewSessions.has(String(ticket || ''))
}

export function revokeLocalHtmlPreviewSession({ userId, ticket } = {}) {
  const key = String(ticket || '')
  const session = previewSessions.get(key)
  if (!session || session.userId !== userId) return false
  previewSessions.delete(key)
  return true
}

export function clearLocalHtmlPreviewSessions() {
  previewSessions.clear()
}
