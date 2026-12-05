import fs from 'node:fs'
import path from 'node:path'
import { finalizeFileSnapshot, recordFileSnapshot } from '../fileSnapshotStore.js'
import { resolveForFileTool } from '../../adapters/fsShellSupport.js'

export const SNAPSHOT_TOOL_NAMES = new Set(['write_file', 'edit_file', 'patch_file', 'apply_patch'])
const PATCH_PATH_RE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu

const TRACKED_READ_OR_OWNED_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'patch_file',
  'apply_patch',
])

const VALID_SHA256_RE = /^[0-9a-f]{64}$/iu

function normalizePathKey(rawPath, projectDirectory = '') {
  const value = String(rawPath || '').trim()
  if (!value) return ''
  const resolved = path.isAbsolute(value)
    ? path.normalize(value)
    : (projectDirectory ? path.resolve(projectDirectory, value) : path.normalize(value))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function addResolvedPathKeys(targetSet, rawPath, { userId = null, projectDirectory = '' } = {}) {
  const raw = String(rawPath || '').trim()
  if (!raw) return
  const directKey = normalizePathKey(raw, projectDirectory)
  if (directKey) targetSet.add(directKey)
  try {
    const resolved = resolveForFileTool(raw, { userId, allowMissing: true })
    if (resolved?.fullPath) {
      targetSet.add(normalizePathKey(resolved.fullPath))
    }
    if (resolved?.displayPath) {
      targetSet.add(normalizePathKey(resolved.displayPath, projectDirectory))
    }
  } catch {
    // Ignore paths that cannot be resolved against current authorization scope.
  }
}

export function collectReadFilePathsInConversation(messages = [], { userId = null, projectDirectory = '' } = {}) {
  const known = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object') continue
    if (message.role === 'tool') {
      const name = String(message.name || '').trim()
      if (!TRACKED_READ_OR_OWNED_TOOLS.has(name)) continue
      try {
        const parsed = JSON.parse(String(message.content || '{}'))
        if (!parsed || parsed.ok === false) continue
        if (typeof parsed.path === 'string') {
          addResolvedPathKeys(known, parsed.path, { userId, projectDirectory })
        }
        if (Array.isArray(parsed.changedPaths)) {
          for (const item of parsed.changedPaths) {
            addResolvedPathKeys(known, item, { userId, projectDirectory })
          }
        }
      } catch {
        // Ignore unparseable tool results.
      }
      continue
    }
    if (message.role === 'system' || message.role === 'user') {
      const text = typeof message.content === 'string' ? message.content : ''
      if (/\[MENTIONED CONTEXT\]/u.test(text)) {
        for (const match of text.matchAll(/^---\s*File:\s*([^\r\n]+?)\s*---$/gmu)) {
          addResolvedPathKeys(known, match[1], { userId, projectDirectory })
        }
      }
      if (text.includes('Tool: read_file') && text.includes('Access succeeded: yes')) {
        for (const match of text.matchAll(/Path:\s*([^\r\n]+)\r?\nTool:\s*read_file\b/giu)) {
          addResolvedPathKeys(known, match[1], { userId, projectDirectory })
        }
      }
    }
  }
  return known
}

export function recordKnownFilePaths(targetSet, {
  toolName,
  args = null,
  result = null,
  userId = null,
  projectDirectory = '',
} = {}) {
  if (!(targetSet instanceof Set)) return targetSet
  if (!TRACKED_READ_OR_OWNED_TOOLS.has(String(toolName || '').trim())) return targetSet
  if (!result || result.ok === false) return targetSet
  if (typeof result.path === 'string') {
    addResolvedPathKeys(targetSet, result.path, { userId, projectDirectory })
  }
  if (typeof args?.path === 'string') {
    addResolvedPathKeys(targetSet, args.path, { userId, projectDirectory })
  }
  if (Array.isArray(result.changedPaths)) {
    for (const item of result.changedPaths) {
      addResolvedPathKeys(targetSet, item, { userId, projectDirectory })
    }
  }
  return targetSet
}

/**
 * Enforce Claude-Code-grade read-before-overwrite discipline for existing files.
 *
 * Creating a new file is always allowed. Modifying or overwriting an existing
 * file requires either prior read evidence in the conversation (read_file,
 * @file pre-injection, or an earlier write/edit in this session) or an explicit
 * expected_sha256 version precondition.
 */
export function validateReadBeforeOverwrite({
  toolName,
  args = {},
  messages = [],
  extraKnownPaths = null,
  userId = null,
  projectDirectory = '',
  locale = 'zh',
} = {}) {
  if (toolName !== 'write_file' && toolName !== 'edit_file') return null
  const rawPath = String(args?.path || '').trim()
  if (!rawPath) return null
  const expectedSha = String(args?.expected_sha256 ?? args?.expectedSha256 ?? '').trim()
  if (VALID_SHA256_RE.test(expectedSha)) return null

  let resolved
  try {
    resolved = resolveForFileTool(rawPath, { userId, write: true, allowMissing: true })
  } catch {
    // Let normal authorization / path-validation errors surface downstream.
    return null
  }
  const fullPath = resolved?.fullPath
  if (!fullPath) return null
  let stat
  try {
    stat = fs.statSync(fullPath)
  } catch {
    return null
  }
  if (!stat.isFile()) return null

  const knownPaths = collectReadFilePathsInConversation(messages, { userId, projectDirectory })
  const targetKey = normalizePathKey(fullPath)
  const displayKey = normalizePathKey(resolved.displayPath || rawPath, projectDirectory)
  if (knownPaths.has(targetKey)
    || (displayKey && knownPaths.has(displayKey))
    || extraKnownPaths?.has?.(targetKey)
    || (displayKey && extraKnownPaths?.has?.(displayKey))) {
    return null
  }

  return {
    ok: false,
    code: 'FILE_READ_REQUIRED',
    path: resolved.displayPath || rawPath,
    retryable: true,
    error: locale === 'en'
      ? `Refusing to modify existing file "${resolved.displayPath || rawPath}" because it has not been read in this conversation yet. Call read_file first to inspect its current content and sha256.`
      : `拒绝直接修改或覆盖本会话尚未读取过的已有文件「${resolved.displayPath || rawPath}」。请先调用 read_file 查看最新内容并获取 sha256，再执行修改。`,
    hint: 'Call read_file on this path first, then retry with the returned sha256 as expected_sha256.',
  }
}

function extractSnapshotPaths(name, args) {
  const paths = []
  const seen = new Set()
  const add = (raw) => {
    const trimmed = String(raw || '').trim()
    if (trimmed && !seen.has(trimmed)) { seen.add(trimmed); paths.push(trimmed) }
  }
  if (args?.path) add(args.path)
  if ((name === 'apply_patch' || name === 'patch_file') && typeof args?.patch === 'string') {
    for (const match of args.patch.matchAll(PATCH_PATH_RE)) add(match[1])
  }
  return paths
}

export async function recordPreMutationSnapshot({ name, args, job, toolCallId }) {
  if (!job?.sessionId || !job?.id || !toolCallId || !SNAPSHOT_TOOL_NAMES.has(name) || args?.dry_run === true) return null
  const rawPaths = extractSnapshotPaths(name, args)
  if (rawPaths.length === 0) return null
  const recorded = []
  for (const rawPath of rawPaths) {
    let resolved
    try { resolved = resolveForFileTool(rawPath, { userId: job.userId, write: true, allowMissing: true }) } catch { continue }
    let beforeContent = null
    try {
      if (fs.existsSync(resolved.fullPath) && fs.statSync(resolved.fullPath).isFile()) beforeContent = fs.readFileSync(resolved.fullPath)
    } catch { continue }
    try {
      const snap = recordFileSnapshot({
        userId: job.userId, sessionId: job.sessionId, turnId: job.id, toolCallId, toolName: name, filePath: resolved.fullPath, beforeContent,
      })
      if (snap) recorded.push({ ...snap, rawPath, displayPath: resolved.displayPath })
    } catch { /* best-effort */ }
  }
  if (recorded.length === 0) return null
  return recorded.length === 1 && name !== 'apply_patch' ? recorded[0] : recorded
}

function finalizeOneSnapshot(snapshot, { exists, sha256, bytes }) {
  if (!snapshot) return null
  try {
    if (!exists) return finalizeFileSnapshot({ userId: snapshot.userId, id: snapshot.id, afterExists: false, afterSha256: null, afterBytes: 0 })
    if (!/^[a-f0-9]{64}$/u.test(String(sha256 || '')) || !Number.isSafeInteger(bytes) || bytes < 0) return null
    return finalizeFileSnapshot({ userId: snapshot.userId, id: snapshot.id, afterExists: true, afterSha256: sha256, afterBytes: bytes })
  } catch { return null }
}

export function finalizePreMutationSnapshot({ snapshot, result }) {
  if (!snapshot || result?.ok !== true) return null
  if (!Array.isArray(snapshot)) {
    return finalizeOneSnapshot(snapshot, { exists: true, sha256: String(result?.sha256 || '').trim(), bytes: Number(result?.bytes) })
  }
  const changeByPath = new Map()
  for (const change of Array.isArray(result?.changes) ? result.changes : []) {
    if (change?.path) changeByPath.set(String(change.path), change)
    if (change?.movedTo) changeByPath.set(String(change.movedTo), change)
  }
  const finalized = []
  for (const item of snapshot) {
    const match = changeByPath.get(item.displayPath) || changeByPath.get(item.rawPath)
    if (match?.op === 'delete' || (match?.movedTo && match.path === item.displayPath && match.movedTo !== item.displayPath)) {
      finalized.push(finalizeOneSnapshot(item, { exists: false }))
    } else if (match?.sha256 && Number.isSafeInteger(match?.bytes)) {
      finalized.push(finalizeOneSnapshot(item, { exists: true, sha256: match.sha256, bytes: match.bytes }))
    } else if (result?.sha256 && Number.isSafeInteger(result?.bytes)) {
      finalized.push(finalizeOneSnapshot(item, { exists: true, sha256: result.sha256, bytes: result.bytes }))
    }
  }
  return finalized
}
