import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeMutationTarget } from './heuristics/mutationClassification.js'

const MAX_BASELINE_ENTRIES = 20_000
const GIT_TOPLEVEL_TIMEOUT_MS = 2_500
const GIT_STATUS_TIMEOUT_MS = 4_000
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024

function baselineKey(relativePath) {
  const normalized = normalizeMutationTarget(relativePath)
  if (!normalized) return ''
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function parsePorcelainStatusEntries(stdout = '') {
  const records = String(stdout || '').split('\0')
  const entries = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record || record.length < 4) continue
    const status = record.slice(0, 2)
    const filePath = record.slice(3)
    const renamed = status.includes('R') || status.includes('C')
    if (renamed) index += 1
    if (filePath) entries.push({ status, path: filePath })
  }
  return entries
}

function statSnapshot(fullPath, status) {
  try {
    const stat = fs.lstatSync(fullPath)
    return [
      String(status || ''),
      1,
      Number(stat.size) || 0,
      Math.trunc(Number(stat.mtimeMs) || 0),
      Math.trunc(Number(stat.ctimeMs) || 0),
    ]
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return [String(status || ''), 0, 0, 0, 0]
    }
    return null
  }
}

/**
 * Snapshot pre-existing dirty/untracked files in a git workspace before a turn
 * runs shell mutations. Later, when `git_status` resolves the `<workspace>`
 * sentinel, files whose status and file stats are unchanged since turn start
 * were not touched by this turn and must not trap verification on unrelated
 * repository work.
 */
export function captureWorkspaceGitBaseline(projectDirectory) {
  if (typeof projectDirectory !== 'string' || !path.isAbsolute(projectDirectory)) return null
  try {
    if (!fs.existsSync(projectDirectory)) return null
    const rawRoot = execFileSync(
      'git',
      ['rev-parse', '--show-toplevel'],
      {
        cwd: projectDirectory,
        encoding: 'utf8',
        timeout: GIT_TOPLEVEL_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim()
    if (!rawRoot) return null
    const repoRoot = path.resolve(rawRoot)
    const normalizedRoot = normalizeMutationTarget(repoRoot)
    if (!normalizedRoot) return null
    const stdout = execFileSync(
      'git',
      ['status', '--porcelain=v1', '-z', '-uall'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: GIT_STATUS_MAX_BUFFER,
        timeout: GIT_STATUS_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    const entries = parsePorcelainStatusEntries(stdout)
    if (entries.length > MAX_BASELINE_ENTRIES) return null
    const files = {}
    for (const entry of entries) {
      const key = baselineKey(entry.path)
      if (!key) continue
      const snapshot = statSnapshot(path.join(repoRoot, entry.path), entry.status)
      if (snapshot) files[key] = snapshot
    }
    return {
      version: 1,
      root: normalizedRoot,
      files,
    }
  } catch {
    return null
  }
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
    if (++count > MAX_BASELINE_ENTRIES) return null
    if (!Array.isArray(entry) || entry.length !== 5) return null
    const [status, existsFlag, size, mtimeMs, ctimeMs] = entry
    if (typeof status !== 'string'
      || (existsFlag !== 0 && existsFlag !== 1)
      || !Number.isSafeInteger(size) || size < 0
      || !Number.isSafeInteger(mtimeMs)
      || !Number.isSafeInteger(ctimeMs)) {
      return null
    }
    const key = baselineKey(rawKey)
    if (key) files[key] = [status, existsFlag, size, mtimeMs, ctimeMs]
  }
  return { version: 1, root: normalizedRoot, files }
}

/**
 * Returns true ONLY when the file existed in the pre-turn git baseline with
 * the exact same git status and lstat metadata (existence, size, mtime, ctime).
 * Any new, modified, deleted, or status-changed file returns false so it stays
 * subject to mandatory post-mutation verification.
 */
export function isUnchangedFromWorkspaceGitBaseline(relativePath, status, fullPath, baseline) {
  if (!baseline || baseline.version !== 1 || !baseline.files) return false
  if (typeof status !== 'string' || !status) return false
  const key = baselineKey(relativePath)
  if (!key || !Object.hasOwn(baseline.files, key)) return false
  const prior = baseline.files[key]
  if (!Array.isArray(prior) || prior.length !== 5) return false
  const [priorStatus, priorExists, priorSize, priorMtime, priorCtime] = prior
  if (priorStatus !== status) return false
  const current = statSnapshot(fullPath, status)
  if (!current) return false
  const [, currentExists, currentSize, currentMtime, currentCtime] = current
  if (currentExists !== priorExists) return false
  if (currentExists === 0) return true
  return currentSize === priorSize
    && currentMtime === priorMtime
    && currentCtime === priorCtime
}
