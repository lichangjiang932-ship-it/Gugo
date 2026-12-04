import fs from 'node:fs'
import path from 'node:path'
import { normalizeMutationTarget } from './heuristics/mutationClassification.js'

export const MAX_FS_BASELINE_FILES = 5_000
export const MAX_FS_BASELINE_DEPTH = 10

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'vendor',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.angular',
  '.turbo',
  '.parcel-cache',
  '.cache',
  '.gradle',
  'server-data',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.eggs',
  '.venv',
  'venv',
])

function baselineKey(relativePath) {
  const normalized = normalizeMutationTarget(relativePath)
  if (!normalized) return ''
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function sameRoot(left, right) {
  const normLeft = normalizeMutationTarget(path.resolve(String(left || '')))
  const normRight = normalizeMutationTarget(path.resolve(String(right || '')))
  if (!normLeft || !normRight) return false
  return process.platform === 'win32'
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight
}

function scanWorkspaceFiles(rootDir, { maxFiles = MAX_FS_BASELINE_FILES, maxDepth = MAX_FS_BASELINE_DEPTH } = {}) {
  const files = {}
  const pending = [{ dir: rootDir, rel: '', depth: 0 }]
  let count = 0

  while (pending.length > 0) {
    const { dir, rel, depth } = pending.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return { truncated: true, files: {} }
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        if (depth + 1 > maxDepth) return { truncated: true, files: {} }
        pending.push({ dir: fullPath, rel: entryRel, depth: depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      count += 1
      if (count > maxFiles) return { truncated: true, files: {} }
      try {
        const stat = fs.lstatSync(fullPath)
        const key = baselineKey(entryRel)
        if (key) {
          files[key] = [
            entryRel,
            Number(stat.size) || 0,
            Math.trunc(Number(stat.mtimeMs) || 0),
            Math.trunc(Number(stat.ctimeMs) || 0),
          ]
        }
      } catch {
        return { truncated: true, files: {} }
      }
    }
  }
  return { truncated: false, files }
}

function hasAncestorGitMarker(projectDirectory) {
  let current = path.resolve(projectDirectory)
  for (let hops = 0; hops < 64; hops += 1) {
    if (fs.existsSync(path.join(current, '.git'))) return true
    const parent = path.dirname(current)
    if (!parent || parent === current) break
    current = parent
  }
  return false
}

/**
 * Snapshot a bounded non-Git workspace before a turn runs shell commands so
 * unattributed shell mutations inside the authorized project directory can be
 * deterministically discovered and verified on disk without requiring `.git`.
 * Returns null for Git repositories (including subdirectories of a Git repo,
 * handled by `workspaceGitBaseline.js`) and marks oversized trees
 * `truncated: true` so verification fails closed.
 */
export function captureWorkspaceFsBaseline(projectDirectory, options = {}) {
  if (typeof projectDirectory !== 'string' || !path.isAbsolute(projectDirectory)) return null
  try {
    if (!fs.existsSync(projectDirectory) || !fs.statSync(projectDirectory).isDirectory()) return null
    if (hasAncestorGitMarker(projectDirectory)) return null
    const resolvedRoot = path.resolve(projectDirectory)
    const normalizedRoot = normalizeMutationTarget(resolvedRoot)
    if (!normalizedRoot) return null
    const scan = scanWorkspaceFiles(resolvedRoot, options)
    return {
      version: 1,
      root: normalizedRoot,
      truncated: scan.truncated,
      files: scan.truncated ? {} : scan.files,
    }
  } catch {
    return null
  }
}

export function restoreWorkspaceFsBaseline(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.version !== 1 || typeof value.root !== 'string' || !value.root.trim()) return null
  if (typeof value.truncated !== 'boolean') return null
  if (!value.files || typeof value.files !== 'object' || Array.isArray(value.files)) return null
  const normalizedRoot = normalizeMutationTarget(value.root)
  if (!normalizedRoot) return null
  if (value.truncated) return { version: 1, root: normalizedRoot, truncated: true, files: {} }
  const files = {}
  let count = 0
  for (const [rawKey, entry] of Object.entries(value.files)) {
    if (++count > MAX_FS_BASELINE_FILES) return null
    if (!Array.isArray(entry) || entry.length !== 4) return null
    const [relPath, size, mtimeMs, ctimeMs] = entry
    if (typeof relPath !== 'string' || !relPath.trim()
      || !Number.isSafeInteger(size) || size < 0
      || !Number.isSafeInteger(mtimeMs)
      || !Number.isSafeInteger(ctimeMs)) {
      return null
    }
    const key = baselineKey(rawKey)
    if (key) files[key] = [relPath, size, mtimeMs, ctimeMs]
  }
  return { version: 1, root: normalizedRoot, truncated: false, files }
}

export function diffWorkspaceFsBaseline(projectDirectory, baseline, options = {}) {
  if (!baseline || baseline.version !== 1 || !baseline.files) {
    return { ok: false, reason: 'missing_fs_baseline', changed: [], deleted: [] }
  }
  if (baseline.truncated) {
    return { ok: false, reason: 'fs_baseline_truncated', changed: [], deleted: [] }
  }
  if (!projectDirectory || !sameRoot(projectDirectory, baseline.root)) {
    return { ok: false, reason: 'fs_baseline_root_mismatch', changed: [], deleted: [] }
  }
  const currentScan = scanWorkspaceFiles(path.resolve(projectDirectory), options)
  if (currentScan.truncated) {
    return { ok: false, reason: 'fs_scan_truncated', changed: [], deleted: [] }
  }

  const changed = []
  const deleted = []
  for (const [key, entry] of Object.entries(currentScan.files)) {
    const prior = baseline.files[key]
    if (!prior || prior[1] !== entry[1] || prior[2] !== entry[2] || prior[3] !== entry[3]) {
      changed.push(entry[0])
    }
  }
  for (const [key, prior] of Object.entries(baseline.files)) {
    if (!Object.hasOwn(currentScan.files, key)) {
      deleted.push(prior[0])
    }
  }
  changed.sort()
  deleted.sort()
  return { ok: true, changed, deleted }
}
