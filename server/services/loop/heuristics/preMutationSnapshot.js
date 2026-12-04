import fs from 'node:fs'
import {
  finalizeFileSnapshot,
  recordFileSnapshot,
} from '../../fileSnapshotStore.js'
import {
  resolveForFileTool,
} from '../../../adapters/fsShellTools.js'

export const SNAPSHOT_TOOL_NAMES = new Set(['write_file', 'edit_file', 'patch_file', 'apply_patch'])

const PATCH_PATH_RE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu

function extractSnapshotPaths(name, args) {
  const paths = []
  const seen = new Set()
  const add = (raw) => {
    const trimmed = String(raw || '').trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    paths.push(trimmed)
  }
  if (args?.path) add(args.path)
  if ((name === 'apply_patch' || name === 'patch_file') && typeof args?.patch === 'string') {
    for (const match of args.patch.matchAll(PATCH_PATH_RE)) {
      add(match[1])
    }
  }
  return paths
}

/**
 * Record before-images for file-mutating tools (`write_file`, `edit_file`,
 * `patch_file`, `apply_patch`) so a turn can be rewound cleanly.
 * Best-effort: snapshot failures never block the real mutation.
 */
export async function recordPreMutationSnapshot({ name, args, job, toolCallId }) {
  if (!job?.sessionId || !job?.id || !toolCallId || !SNAPSHOT_TOOL_NAMES.has(name)) return null
  if (args?.dry_run === true) return null
  const rawPaths = extractSnapshotPaths(name, args)
  if (rawPaths.length === 0) return null

  const recorded = []
  for (const rawPath of rawPaths) {
    let resolved
    try {
      resolved = resolveForFileTool(rawPath, { userId: job.userId, write: true, allowMissing: true })
    } catch {
      continue
    }
    let beforeContent = null
    try {
      if (fs.existsSync(resolved.fullPath) && fs.statSync(resolved.fullPath).isFile()) {
        beforeContent = fs.readFileSync(resolved.fullPath)
      }
    } catch {
      continue
    }
    try {
      const snap = recordFileSnapshot({
        userId: job.userId,
        sessionId: job.sessionId,
        turnId: job.id,
        toolCallId,
        toolName: name,
        filePath: resolved.fullPath,
        beforeContent,
      })
      if (snap) recorded.push({ ...snap, rawPath, displayPath: resolved.displayPath })
    } catch { /* snapshot is best-effort */ }
  }
  if (recorded.length === 0) return null
  return recorded.length === 1 && name !== 'apply_patch' ? recorded[0] : recorded
}

function finalizeOneSnapshot(snapshot, { exists, sha256, bytes }) {
  if (!snapshot) return null
  try {
    if (!exists) {
      return finalizeFileSnapshot({
        userId: snapshot.userId,
        id: snapshot.id,
        afterExists: false,
        afterSha256: null,
        afterBytes: 0,
      })
    }
    if (!/^[a-f0-9]{64}$/u.test(String(sha256 || '')) || !Number.isSafeInteger(bytes) || bytes < 0) return null
    return finalizeFileSnapshot({
      userId: snapshot.userId,
      id: snapshot.id,
      afterExists: true,
      afterSha256: sha256,
      afterBytes: bytes,
    })
  } catch {
    return null
  }
}

export function finalizePreMutationSnapshot({ snapshot, result }) {
  if (!snapshot || result?.ok !== true) return null
  if (!Array.isArray(snapshot)) {
    return finalizeOneSnapshot(snapshot, {
      exists: true,
      sha256: String(result?.sha256 || '').trim(),
      bytes: Number(result?.bytes),
    })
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
