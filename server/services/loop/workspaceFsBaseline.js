import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeMutationTarget } from './heuristics/mutationClassification.js'

export const MAX_FS_BASELINE_FILES = 5_000
export const MAX_FS_BASELINE_DEPTH = 10
export const DEFAULT_FS_BASELINE_MAX_DURATION_MS = 1_500
const MAX_GIT_BASELINE_ENTRIES = 20_000
const GIT_TOPLEVEL_TIMEOUT_MS = 2_500
const GIT_STATUS_TIMEOUT_MS = 4_000
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024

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

function scanWorkspaceFiles(rootDir, {
  maxFiles = MAX_FS_BASELINE_FILES,
  maxDepth = MAX_FS_BASELINE_DEPTH,
  maxDurationMs = DEFAULT_FS_BASELINE_MAX_DURATION_MS,
} = {}) {
  const files = {}
  const pending = [{ dir: rootDir, rel: '', depth: 0 }]
  const deadline = Number.isFinite(Number(maxDurationMs)) && Number(maxDurationMs) > 0
    ? Date.now() + Number(maxDurationMs)
    : Number.POSITIVE_INFINITY
  let count = 0

  while (pending.length > 0) {
    if (Date.now() > deadline) return { truncated: true, files: {} }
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

async function scanWorkspaceFilesAsync(rootDir, {
  maxFiles = MAX_FS_BASELINE_FILES,
  maxDepth = MAX_FS_BASELINE_DEPTH,
  maxDurationMs = DEFAULT_FS_BASELINE_MAX_DURATION_MS,
} = {}) {
  const files = {}
  const pending = [{ dir: rootDir, rel: '', depth: 0 }]
  const deadline = Number.isFinite(Number(maxDurationMs)) && Number(maxDurationMs) > 0
    ? Date.now() + Number(maxDurationMs)
    : Number.POSITIVE_INFINITY
  let count = 0

  while (pending.length > 0) {
    if (Date.now() > deadline) return { truncated: true, files: {} }
    const { dir, rel, depth } = pending.pop()
    let entries
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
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
        const stat = await fs.promises.lstat(fullPath)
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

export async function captureWorkspaceFsBaselineAsync(projectDirectory, options = {}) {
  if (typeof projectDirectory !== 'string' || !path.isAbsolute(projectDirectory)) return null
  try {
    const stat = await fs.promises.stat(projectDirectory)
    if (!stat.isDirectory()) return null
    if (hasAncestorGitMarker(projectDirectory)) return null
    const resolvedRoot = path.resolve(projectDirectory)
    const normalizedRoot = normalizeMutationTarget(resolvedRoot)
    if (!normalizedRoot) return null
    const scan = await scanWorkspaceFilesAsync(resolvedRoot, options)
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

function parsePorcelainStatusEntries(stdout = '') {
  const records = String(stdout || '').split('\0')
  const entries = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record || record.length < 4) continue
    const status = record.slice(0, 2)
    const filePath = record.slice(3)
    if (status.includes('R') || status.includes('C')) index += 1
    if (filePath) entries.push({ status, path: filePath })
  }
  return entries
}

function gitStatSnapshot(fullPath, status) {
  try {
    const stat = fs.lstatSync(fullPath)
    return [String(status || ''), 1, Number(stat.size) || 0, Math.trunc(Number(stat.mtimeMs) || 0), Math.trunc(Number(stat.ctimeMs) || 0)]
  } catch (error) {
    return error?.code === 'ENOENT' ? [String(status || ''), 0, 0, 0, 0] : null
  }
}

export function captureWorkspaceGitBaseline(projectDirectory) {
  if (typeof projectDirectory !== 'string' || !path.isAbsolute(projectDirectory)) return null
  try {
    if (!fs.existsSync(projectDirectory)) return null
    const rawRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: projectDirectory, encoding: 'utf8', timeout: GIT_TOPLEVEL_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!rawRoot) return null
    const repoRoot = path.resolve(rawRoot)
    const normalizedRoot = normalizeMutationTarget(repoRoot)
    if (!normalizedRoot) return null
    // A pre-turn status check should leave the user's index untouched.
    const stdout = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--', '.'], {
      cwd: projectDirectory, encoding: 'utf8', maxBuffer: GIT_STATUS_MAX_BUFFER, timeout: GIT_STATUS_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
    const entries = parsePorcelainStatusEntries(stdout)
    if (entries.length > MAX_GIT_BASELINE_ENTRIES) return null
    const files = {}
    for (const entry of entries) {
      const key = baselineKey(entry.path)
      if (!key) continue
      const snapshot = gitStatSnapshot(path.join(repoRoot, entry.path), entry.status)
      if (snapshot) files[key] = snapshot
    }
    return { version: 1, root: normalizedRoot, files }
  } catch { return null }
}

export function restoreWorkspaceGitBaseline(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.version !== 1 || typeof value.root !== 'string' || !value.root.trim()) return null
  if (!value.files || typeof value.files !== 'object' || Array.isArray(value.files)) return null
  const normalizedRoot = normalizeMutationTarget(value.root)
  if (!normalizedRoot) return null
  const files = {}
  let count = 0
  for (const [rawKey, entry] of Object.entries(value.files)) {
    if (++count > MAX_GIT_BASELINE_ENTRIES || !Array.isArray(entry) || entry.length !== 5) return null
    const [status, existsFlag, size, mtimeMs, ctimeMs] = entry
    if (typeof status !== 'string' || (existsFlag !== 0 && existsFlag !== 1)
      || !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(mtimeMs) || !Number.isSafeInteger(ctimeMs)) return null
    const key = baselineKey(rawKey)
    if (key) files[key] = [status, existsFlag, size, mtimeMs, ctimeMs]
  }
  return { version: 1, root: normalizedRoot, files }
}

export function isUnchangedFromWorkspaceGitBaseline(relativePath, status, fullPath, baseline) {
  if (!baseline || baseline.version !== 1 || !baseline.files || typeof status !== 'string' || !status) return false
  const key = baselineKey(relativePath)
  if (!key || !Object.hasOwn(baseline.files, key)) return false
  const prior = baseline.files[key]
  if (!Array.isArray(prior) || prior.length !== 5) return false
  const [priorStatus, priorExists, priorSize, priorMtime, priorCtime] = prior
  if (priorStatus !== status) return false
  const current = gitStatSnapshot(fullPath, status)
  if (!current) return false
  const [, currentExists, currentSize, currentMtime, currentCtime] = current
  if (currentExists !== priorExists) return false
  if (currentExists === 0) return true
  return currentSize === priorSize && currentMtime === priorMtime && currentCtime === priorCtime
}
