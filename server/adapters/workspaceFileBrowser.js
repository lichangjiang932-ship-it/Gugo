import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveForFileTool } from './fsShellSupport.js'
import { localFileMimeType } from '../services/verifiedLocalFileService.js'

const MAX_OPEN_FILES = 512
const OPEN_TTL_MS = 2 * 60 * 60 * 1000
const MAX_SEARCH_RESULTS = 100
const MAX_SEARCH_ENTRIES = 25_000
const MAX_SEARCH_DIRS = 2_000
const SEARCH_BUDGET_MS = 2_500
const SEARCH_IGNORED = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', '__pycache__', '.cache'])
const LARGE_PREVIEW_LIMIT = 64 * 1024 * 1024
const TEXT_PREVIEW_LIMIT = 4 * 1024 * 1024
const tickets = new Map()
const keyToTicket = new Map()

function fileError(code, statusCode, message) {
  return Object.assign(new Error(message), { code, statusCode })
}

function pathKey(value) {
  return path.normalize(value)
}

function insideDirectory(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
}

function insideCanonicalDirectory(root, candidate) {
  const base = pathKey(root)
  const target = pathKey(candidate)
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}

function canonicalAuthorizedPath(userId, rawPath) {
  const resolved = resolveForFileTool(rawPath, { userId })
  const fullPath = fs.realpathSync.native(resolved.fullPath)
  if (resolved.rootPath && !insideCanonicalDirectory(fs.realpathSync.native(resolved.rootPath), fullPath)) {
    throw fileError('WORKSPACE_FILE_OUTSIDE_GRANT', 403, 'File resolves outside the authorized grant')
  }
  return fullPath
}

function validatePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 32_768 || value.includes('\0')
    || value.split(/[/\\]/u).includes('..') || /^[/\\]{2}[?.][/\\]/u.test(value)
    || (process.platform === 'win32' && (/^[a-z]:[^/\\]/iu.test(value) || value.slice(path.parse(value).root.length).includes(':')))) {
    throw fileError('WORKSPACE_FILE_PATH_INVALID', 400, 'Invalid workspace file path')
  }
  return value
}

function fsFailure(cause) {
  if (cause?.statusCode) return cause
  if (['ENOENT', 'ENOTDIR'].includes(cause?.code)) return fileError('WORKSPACE_FILE_NOT_FOUND', 404, 'Workspace file no longer exists')
  if (['EACCES', 'EPERM'].includes(cause?.code)) return fileError('WORKSPACE_FILE_ACCESS_DENIED', 403, 'Workspace file access is denied')
  return fileError('WORKSPACE_FILE_UNAVAILABLE', 409, 'Workspace file is not currently available')
}

function resolveRoot(userId, rawPath) {
  const requested = validatePath(rawPath)
  if (!path.isAbsolute(requested)) throw fileError('WORKSPACE_ROOT_REQUIRED', 400, 'Select an authorized workspace directory')
  const root = canonicalAuthorizedPath(userId, requested)
  if (!fs.statSync(root).isDirectory()) throw fileError('WORKSPACE_ROOT_REQUIRED', 400, 'Workspace root must be a directory')
  return root
}

function resolveInsideRoot(userId, root, rawPath) {
  const requested = validatePath(rawPath)
  const candidate = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(root, requested)
  if (!insideDirectory(root, candidate)) throw fileError('WORKSPACE_FILE_OUTSIDE_ROOT', 403, 'File is outside the selected workspace')
  const fullPath = canonicalAuthorizedPath(userId, candidate)
  if (!insideCanonicalDirectory(root, fullPath)) throw fileError('WORKSPACE_FILE_OUTSIDE_ROOT', 403, 'File resolves outside the selected workspace')
  return fullPath
}

// A human workspace reader, never a verified task-delivery receipt.
export function resolveWorkspaceFilePath({ userId, workspacePath, rawPath }) {
  try {
    const root = resolveRoot(userId, workspacePath)
    const fullPath = resolveInsideRoot(userId, root, rawPath)
    const stat = fs.statSync(fullPath, { bigint: true })
    if (!stat.isFile()) throw fileError('WORKSPACE_FILE_NOT_REGULAR', 400, 'Select a regular workspace file')
    return { root, fullPath, stat }
  } catch (cause) {
    throw fsFailure(cause)
  }
}

function fileInfo({ root, fullPath, stat }) {
  const filename = path.basename(fullPath)
  const type = path.extname(filename).slice(1).toLowerCase()
  const mimeType = localFileMimeType(filename)
  const size = Number(stat.size)
  const nativeStream = /^(?:application\/pdf|audio\/|video\/)/u.test(mimeType)
  const text = /^text\/|^application\/(?:json|xml)/u.test(mimeType) || /^(?:md|markdown|mdx|csv|tsv|js|jsx|ts|tsx|py|rs|go|java|c|cpp|h|css|json|xml|txt|log|yaml|yml|toml|ini|conf|ps1|sh)$/u.test(type)
  const previewUnavailable = !nativeStream && size > (text ? TEXT_PREVIEW_LIMIT : LARGE_PREVIEW_LIMIT)
    ? 'size' : ''
  return { path: fullPath, filename, type, mimeType, size, previewUnavailable, workspaceFile: true,
    relativePath: path.relative(root, fullPath).split(path.sep).join('/') }
}

function identityFor(userId, root, fullPath) {
  return 'workspace-' + createHash('sha256').update(JSON.stringify([String(userId), pathKey(root), pathKey(fullPath)])).digest('hex')
}

function dropTicket(ticket, entry) {
  tickets.delete(ticket)
  if (keyToTicket.get(entry.id) === ticket) keyToTicket.delete(entry.id)
}

function pruneTickets(now) {
  for (const [ticket, entry] of tickets) {
    if (entry.expiresAt <= now) dropTicket(ticket, entry)
  }
}

function issueTicket(entry) {
  const now = Date.now()
  pruneTickets(now)
  const previous = keyToTicket.get(entry.id)
  if (previous && tickets.has(previous)) {
    tickets.delete(previous)
    tickets.set(previous, { ...entry, expiresAt: now + OPEN_TTL_MS })
    return previous
  }
  if (tickets.size >= MAX_OPEN_FILES) {
    const [ticket, old] = tickets.entries().next().value
    dropTicket(ticket, old)
  }
  const ticket = randomBytes(24).toString('base64url')
  tickets.set(ticket, { ...entry, expiresAt: now + OPEN_TTL_MS })
  keyToTicket.set(entry.id, ticket)
  return ticket
}

export function openWorkspaceFile({ userId, workspacePath, rawPath }) {
  const resolved = resolveWorkspaceFilePath({ userId, workspacePath, rawPath })
  const id = identityFor(userId, resolved.root, resolved.fullPath)
  const ticket = issueTicket({ id, userId, root: resolved.root, fullPath: resolved.fullPath })
  return { id, ...fileInfo(resolved), url: '/api/local-files/workspace-file/' + ticket }
}

export function getWorkspaceFileTicket({ userId, ticket }) {
  const now = Date.now()
  pruneTickets(now)
  const entry = tickets.get(String(ticket || ''))
  if (!entry || entry.userId !== userId) throw fileError('WORKSPACE_FILE_TICKET_NOT_FOUND', 404, 'Reopen the workspace file')
  const resolved = resolveWorkspaceFilePath({ userId, workspacePath: entry.root, rawPath: entry.fullPath })
  if (pathKey(resolved.root) !== pathKey(entry.root) || pathKey(resolved.fullPath) !== pathKey(entry.fullPath)) {
    throw fileError('WORKSPACE_FILE_CHANGED', 409, 'Workspace path changed; reopen the file')
  }
  tickets.delete(ticket)
  tickets.set(ticket, { ...entry, expiresAt: now + OPEN_TTL_MS })
  return { ...resolved, ...fileInfo(resolved), id: entry.id, etag: '"workspace-' + entry.id + '-' + resolved.stat.size + '-' + resolved.stat.mtimeNs + '"' }
}

function sameFile(left, right) {
  return right.isFile() && left.dev === right.dev && left.ino === right.ino
    && left.birthtimeNs === right.birthtimeNs && left.size === right.size && left.mtimeNs === right.mtimeNs
}

// Stream from the checked descriptor, not a reopened path.
function openCheckedWorkspaceDescriptor(file, resolveCurrent) {
  let fd
  try {
    fd = fs.openSync(file.fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0))
    const opened = fs.fstatSync(fd, { bigint: true })
    const current = resolveCurrent()
    if (!sameFile(file.stat, opened) || !sameFile(current.stat, opened)) {
      throw fileError('WORKSPACE_FILE_CHANGED', 409, 'Workspace file changed; reopen the file')
    }
    return { ...current, fd }
  } catch (cause) {
    if (typeof fd === 'number') fs.closeSync(fd)
    throw fsFailure(cause)
  }
}

export function openWorkspaceFileContent(options) {
  return openCheckedWorkspaceDescriptor(getWorkspaceFileTicket(options), () => getWorkspaceFileTicket(options))
}

export function openWorkspacePathContent({ userId, workspacePath, rawPath, expectedPath }) {
  const current = () => {
    const resolved = resolveWorkspaceFilePath({ userId, workspacePath, rawPath })
    if (pathKey(resolved.root) !== pathKey(workspacePath) || pathKey(resolved.fullPath) !== pathKey(expectedPath)) {
      throw fileError('WORKSPACE_FILE_CHANGED', 409, 'Workspace resource changed')
    }
    return resolved
  }
  return openCheckedWorkspaceDescriptor(current(), current)
}

function normalizedSearch(value) {
  return String(value || '').trim().replaceAll('\\', '/').toLowerCase()
}

function matchFile(root, fullPath, name, needle) {
  const relativePath = path.relative(root, fullPath).split(path.sep).join('/')
  const candidate = normalizedSearch(relativePath)
  const lowerName = name.toLowerCase()
  if (!candidate.includes(needle) && !normalizedSearch(fullPath).includes(needle)) return null
  const score = lowerName === needle || candidate === needle ? 0 : lowerName.startsWith(needle) ? 1 : lowerName.includes(needle) ? 2 : 3
  return { kind: 'file', name, path: fullPath, relativePath, score }
}

async function scanDirectory({ userId, root, requested, visitor, signal }) {
  try {
    const fullPath = resolveInsideRoot(userId, root, requested)
    const directory = await fs.promises.opendir(fullPath)
    try {
      if (resolveInsideRoot(userId, root, requested) !== fullPath) {
        await directory.close()
        return false
      }
    } catch (error) {
      await directory.close().catch(() => {})
      throw error
    }
    for await (const entry of directory) {
      if (signal?.aborted || !visitor(fullPath, entry)) return false
    }
    return true
  } catch (cause) {
    if (requested === root) throw fsFailure(cause)
    return false
  }
}

function compareMatches(left, right) {
  return left.score - right.score || left.relativePath.localeCompare(right.relativePath)
}

export async function searchWorkspaceFiles({ userId, workspacePath, query, limit = 50, signal }) {
  let root
  try { root = resolveRoot(userId, workspacePath) } catch (cause) { throw fsFailure(cause) }
  const needle = normalizedSearch(query)
  if (!needle || needle.length > 500) return { items: [], truncated: false }
  const safeLimit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(Number(limit) || 50)))
  const startedAt = Date.now()
  const dirs = [root]
  const matches = []
  let scanned = 0
  let directoryIndex = 0
  let matchCount = 0
  let truncated = false
  const hasBudget = () => !signal?.aborted && scanned < MAX_SEARCH_ENTRIES && Date.now() - startedAt < SEARCH_BUDGET_MS
  const visitor = (dir, entry) => {
    if (!hasBudget()) return false
    scanned += 1
    const fullPath = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) return true
    if (entry.isDirectory() && !SEARCH_IGNORED.has(entry.name.toLowerCase())) {
      if (dirs.length < MAX_SEARCH_DIRS) dirs.push(fullPath)
      else truncated = true
    } else if (entry.isFile()) {
      const item = matchFile(root, fullPath, entry.name, needle)
      if (item) {
        matchCount += 1
        matches.push(item)
        if (matches.length > safeLimit) {
          matches.sort(compareMatches)
          matches.pop()
        }
      }
    }
    return true
  }
  while (directoryIndex < dirs.length && hasBudget()) {
    if (!await scanDirectory({ userId, root, requested: dirs[directoryIndex++], visitor, signal })) truncated = true
  }
  if (pathKey(resolveRoot(userId, workspacePath)) !== pathKey(root)) {
    throw fileError('WORKSPACE_FILE_CHANGED', 409, 'Workspace changed; search again')
  }
  const authorized = matches.sort(compareMatches).filter((item) => {
    try { return resolveInsideRoot(userId, root, item.path) === item.path }
    catch { return false }
  })
  return { items: authorized.map(({ kind, name, path, relativePath }) => ({ kind, name, path, relativePath })),
    truncated: truncated || matchCount > safeLimit || directoryIndex < dirs.length || !hasBudget() }
}
