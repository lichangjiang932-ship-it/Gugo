import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { sanitizeChildEnv } from '../utils/sensitiveEnv.js'
import {
  getProjectDirectory,
  resolveAuthorizedLocalPath,
  withTurnProjectDirectory,
} from './localFileAccessService.js'
import {
  WORKSPACE_TRUST_SCOPES,
  getWorkspaceTrustStatus,
  setWorkspaceTrust,
} from './workspaceTrustService.js'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 15_000
const MAX_PATCH_CHARS = 12_000
const MAX_CHANGED_FILES = 40

function worktreeError(message, code = 'SUBAGENT_WORKTREE_UNAVAILABLE') {
  return Object.assign(new Error(message), { code, retryable: false })
}

function appDataRoot() {
  return path.resolve(process.env.APP_DATA_DIR || path.join(process.cwd(), 'server-data'))
}

async function runGit(args, cwd) {
  const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    env: sanitizeChildEnv({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }),
  })
  return String(stdout || '')
}

async function collectWorktreeChanges(worktreePath) {
  try {
    const statusRaw = await runGit(['status', '--porcelain'], worktreePath)
    const changedFiles = statusRaw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, MAX_CHANGED_FILES)
    if (!changedFiles.length) {
      return { changedFiles: [], diffStat: '', patch: '' }
    }
    // Mark untracked new files as intent-to-add so `git diff` includes their
    // contents before the temporary worktree is removed.
    await runGit(['add', '-N', '--', '.'], worktreePath).catch(() => {})
    const diffStat = (await runGit(['diff', '--stat'], worktreePath).catch(() => '')).trim()
    const rawPatch = await runGit(['diff'], worktreePath).catch(() => '')
    const patch = rawPatch.length > MAX_PATCH_CHARS
      ? `${rawPatch.slice(0, MAX_PATCH_CHARS)}\n[diff truncated]`
      : rawPatch
    return { changedFiles, diffStat, patch }
  } catch {
    return { changedFiles: [], diffStat: '', patch: '' }
  }
}

async function removeWorktree(repoRoot, worktreePath) {
  try {
    await runGit(['worktree', 'remove', '--force', worktreePath], repoRoot)
  } catch {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true })
    } catch { /* best-effort cleanup */ }
    await runGit(['worktree', 'prune'], repoRoot).catch(() => {})
  }
}

export function normalizeSubagentIsolation(value) {
  const raw = String(value || 'inherit').trim().toLowerCase()
  if (raw === 'inherit' || raw === 'worktree') return raw
  throw new Error(`unknown subagent isolation mode: ${raw}`)
}

export function normalizeSubagentMaxTurns(value) {
  if (value === undefined || value === null || value === '') return null
  const num = Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 50) {
    throw new Error('subagent max_turns must be an integer between 1 and 50')
  }
  return num
}

/**
 * Run a subagent operation inside an isolated detached Git worktree when
 * `isolation === 'worktree'`, verifying authorization and workspace trust on
 * the parent repository first and always cleaning up the temporary worktree.
 */
export async function withSubagentWorktree({
  userId = null,
  runId = 'subagent',
  isolation = 'inherit',
  parentDirectory = null,
} = {}, operation) {
  if (isolation !== 'worktree') {
    return { value: await operation(), worktree: null }
  }
  const baseDir = String(parentDirectory || getProjectDirectory({ userId }) || '').trim()
  if (!baseDir || !fs.existsSync(baseDir)) {
    throw worktreeError('Git worktree isolation requires an accessible project directory.')
  }
  // Confirm the caller is authorized for the parent workspace before cloning a
  // worktree from it; never bypass local file authorization.
  resolveAuthorizedLocalPath({ userId, rawPath: baseDir, write: false })

  let repoRoot
  try {
    repoRoot = path.resolve((await runGit(['rev-parse', '--show-toplevel'], baseDir)).trim())
  } catch {
    throw worktreeError('Git worktree isolation requires a Git repository.')
  }
  try {
    await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot)
  } catch {
    throw worktreeError('Git worktree isolation requires a Git repository with at least one commit.')
  }

  const parentTrust = userId ? getWorkspaceTrustStatus({ userId, rootPath: repoRoot }) : null
  const safeId = String(runId || 'run').replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 24) || 'run'
  const worktreesDir = path.join(appDataRoot(), 'subagent-worktrees')
  fs.mkdirSync(worktreesDir, { recursive: true })
  const worktreePath = path.join(worktreesDir, `wt-${safeId}-${crypto.randomUUID().slice(0, 8)}`)

  try {
    await runGit(['worktree', 'add', '--detach', worktreePath, 'HEAD'], repoRoot)
  } catch (cause) {
    throw Object.assign(
      worktreeError(`Failed to create isolated git worktree: ${cause?.stderr || cause?.message || cause}`),
      { cause },
    )
  }

  const canonicalWorktree = fs.realpathSync(worktreePath)
  const relSubdir = path.relative(repoRoot, path.resolve(baseDir))
  const effectiveProjectDir = relSubdir && !relSubdir.startsWith('..') && !path.isAbsolute(relSubdir)
    ? path.join(canonicalWorktree, relSubdir)
    : canonicalWorktree

  let grantedSessionTrust = false
  if (userId && parentTrust?.trusted) {
    try {
      setWorkspaceTrust({
        userId,
        rootPath: canonicalWorktree,
        trusted: true,
        confirmation: 'TRUST_WORKSPACE_CONFIG',
        scope: WORKSPACE_TRUST_SCOPES.SESSION,
      })
      grantedSessionTrust = true
    } catch { /* fallback if trust row cannot be recorded */ }
  }

  try {
    const value = await withTurnProjectDirectory({
      userId,
      projectDirectory: effectiveProjectDir,
      defaultOutputDirectory: effectiveProjectDir,
      authorizedWorktreeRoot: canonicalWorktree,
    }, operation)
    const changes = await collectWorktreeChanges(canonicalWorktree)
    return {
      value,
      worktree: {
        isolated: true,
        repoRoot,
        ...changes,
        cleanedUp: true,
      },
    }
  } finally {
    if (grantedSessionTrust && userId) {
      try {
        setWorkspaceTrust({
          userId,
          rootPath: canonicalWorktree,
          trusted: false,
          scope: WORKSPACE_TRUST_SCOPES.SESSION,
        })
      } catch { /* best-effort cleanup */ }
    }
    await removeWorktree(repoRoot, canonicalWorktree)
  }
}
