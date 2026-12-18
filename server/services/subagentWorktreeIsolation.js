import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { sanitizeChildEnv } from '../utils/sensitiveEnv.js'
import { redactSensitiveText } from '../utils/toolCallHarness.js'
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
const MAX_CAPTURE_PATHS = 512
const MAX_DELIVERY_BYTES = 64 * 1024 * 1024
const PRIVATE_INPUT = /(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|credentials?(?:\.|\/|$)|secrets?(?:\.|\/|$)|id_(?:rsa|ed25519)(?:\.|$))|\.(?:pem|key|pfx|p12|sqlite3?|db)$/iu
const DIFF_ARGS = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']

function worktreeError(message, code = 'SUBAGENT_WORKTREE_UNAVAILABLE') {
  return Object.assign(new Error(message), { code, retryable: false })
}

function appDataRoot() {
  return path.resolve(process.env.APP_DATA_DIR || path.join(process.cwd(), 'server-data'))
}

function gitEnv(overrides = {}) {
  const env = sanitizeChildEnv()
  for (const key of Object.keys(env)) {
    if (/^git_/iu.test(key)) delete env[key]
  }
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...overrides }
}

function gitArgs(args) {
  return ['-c', 'core.quotepath=false', ...args]
}

async function runGit(args, cwd, env) {
  const { stdout } = await execFileAsync('git', gitArgs(args), {
    cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: gitEnv(env),
  })
  return String(stdout || '')
}

function checkedChild(directory, child) {
  if (path.dirname(child) !== directory || fs.realpathSync(child) !== child) {
    throw worktreeError('An isolated worktree storage path could not be verified.')
  }
  return child
}

function privateDirectory(parent, name) {
  const directory = path.join(parent, name)
  fs.mkdirSync(directory, { mode: 0o700, recursive: true })
  return checkedChild(parent, directory)
}

function splitNulList(value) {
  return value.split('\0').filter(Boolean)
}

async function checkoutStatus(repository) {
  try {
    return Boolean(await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], repository))
  } catch {
    return null
  }
}

async function inspectCapture({ worktreePath, gitDir, baseCommit, worktreesDir }) {
  checkedChild(worktreesDir, worktreePath)
  const observedGitDir = fs.realpathSync((await runGit(['rev-parse', '--absolute-git-dir'], worktreePath)).trim())
  if (observedGitDir !== gitDir) throw worktreeError('The isolated worktree identity changed.')
  const status = splitNulList(await runGit([
    'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all',
    '--ignored=matching', '--ignore-submodules=none',
  ], worktreePath))
  if (status.some(line => line.startsWith('!! '))) throw worktreeError('The worktree contains files outside the Git deliverable.')
  const staged = splitNulList(await runGit([...DIFF_ARGS, '--name-only', '-z', baseCommit, '--'], worktreePath))
  const paths = [...new Set([...status.map(line => line.slice(3)), ...staged])]
  if (paths.length > MAX_CAPTURE_PATHS || paths.some(file => PRIVATE_INPUT.test(file) || /\p{Cc}/u.test(file))) {
    throw worktreeError('The worktree cannot be safely represented by a bounded Git patch.')
  }
  return paths
}

function requireBoundedFiles(worktreePath, paths) {
  let remaining = MAX_DELIVERY_BYTES
  for (const entry of paths) {
    const file = path.resolve(worktreePath, entry)
    const relative = path.relative(worktreePath, file)
    if (!relative || path.isAbsolute(relative) || /^(?:\.\.)(?:[\\/]|$)/u.test(relative)) {
      throw worktreeError('An isolated change escaped its worktree path.')
    }
    let info
    try { info = fs.lstatSync(file) } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw error
    }
    if (!info.isFile() || info.size > remaining || fs.realpathSync(file) !== file) {
      throw worktreeError('The isolated files require manual review.')
    }
    remaining -= info.size
  }
}

async function requireNoExternalFilters(worktreePath, paths) {
  for (let index = 0; index < paths.length; index += 24) {
    const attrs = splitNulList(await runGit([
      'check-attr', '-z', 'filter', '--', ...paths.slice(index, index + 24),
    ], worktreePath))
    if (attrs.some((value, i) => i % 3 === 2 && value !== 'unspecified' && value !== 'unset')) {
      throw worktreeError('The worktree requires a content filter; files were kept for manual review.')
    }
  }
}

function patchArguments(baseCommit, extra = []) {
  return [
    ...DIFF_ARGS, '--full-index', '--src-prefix=a/', '--dst-prefix=b/',
    '--ignore-submodules=none', ...extra, baseCommit, '--',
  ]
}

async function digestFile(file) {
  const digest = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

async function writeVerifiedPatch(context, env, file) {
  const child = spawn('git', gitArgs(patchArguments(context.baseCommit, ['--binary'])), {
    cwd: context.worktreePath, env: gitEnv(env), timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  })
  const finished = once(child, 'close').then(([code]) => {
    if (code !== 0) throw worktreeError('Git could not produce a complete worktree patch.')
  })
  const hash = crypto.createHash('sha256')
  let bytes = 0
  const verifySize = new Transform({
    transform(chunk, encoding, next) {
      bytes += chunk.length
      if (bytes > MAX_DELIVERY_BYTES) return next(worktreeError('The isolated patch exceeded its storage limit.'))
      hash.update(chunk)
      return next(null, chunk)
    },
  })
  try {
    await Promise.all([finished, pipeline(child.stdout, verifySize, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }))])
  } catch (error) {
    child.kill()
    await finished.catch(() => {})
    throw error
  }
  const sha256 = hash.digest('hex')
  if (fs.statSync(file).size !== bytes || await digestFile(file) !== sha256) {
    throw worktreeError('The retained worktree patch failed its integrity check.')
  }
  return { bytes, sha256 }
}

async function privateGitIndex(context, stageDirectory) {
  const indexFile = path.join(context.gitDir, 'index')
  const info = fs.lstatSync(indexFile)
  if (!info.isFile() || info.size > MAX_DELIVERY_BYTES) throw worktreeError('The worktree index is not safe to copy.')
  const alternateIndex = path.join(stageDirectory, 'index')
  fs.copyFileSync(indexFile, alternateIndex, fs.constants.COPYFILE_EXCL)
  const objects = privateDirectory(stageDirectory, 'objects')
  const indexSha256 = await digestFile(alternateIndex)
  const originalObjects = fs.realpathSync((await runGit([
    'rev-parse', '--path-format=absolute', '--git-path', 'objects',
  ], context.worktreePath)).trim())
  return { indexFile, indexSha256, env: {
    GIT_INDEX_FILE: alternateIndex,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(originalObjects),
  } }
}

function artifactDetails(context, file, facts) {
  return {
    relativePath: ['subagent-worktrees', 'retained', context.recoveryId, file].join('/'),
    ...facts,
  }
}

async function previewChanges(context, env, paths) {
  const runDiff = extra => runGit(patchArguments(context.baseCommit, extra), context.worktreePath, env).catch(() => null)
  const [rawPatch, stat] = await Promise.all([runDiff([]), runDiff(['--stat'])])
  const safePatch = typeof rawPatch === 'string' ? redactSensitiveText(rawPatch.slice(0, MAX_PATCH_CHARS + 512)) : ''
  const patchTruncated = rawPatch === null || rawPatch.length > MAX_PATCH_CHARS
  return {
    changedFiles: paths.slice(0, MAX_CHANGED_FILES),
    diffStat: redactSensitiveText(stat || '').trim().slice(0, MAX_PATCH_CHARS),
    patch: safePatch.slice(0, MAX_PATCH_CHARS) + (patchTruncated ? '\n[diff preview truncated]' : ''),
    patchTruncated,
  }
}

async function captureWorktreeDelivery(context, paths) {
  requireBoundedFiles(context.worktreePath, paths)
  await requireNoExternalFilters(context.worktreePath, paths)
  const store = privateDirectory(context.worktreesDir, 'retained')
  const staging = checkedChild(store, fs.mkdtempSync(path.join(store, '.capture-')))
  try {
    const publish = privateDirectory(staging, 'delivery')
    const { env, indexFile, indexSha256 } = await privateGitIndex(context, staging)
    const stagedFile = path.join(publish, 'index.patch')
    const staged = await writeVerifiedPatch(context, env, stagedFile)
    await runGit(['add', '-A', '--', '.'], context.worktreePath, env)
    const raw = await runGit(patchArguments(context.baseCommit, ['--raw']), context.worktreePath, env)
    if (/^:(?:160000 \d{6}|\d{6} 160000) /mu.test(raw)) {
      throw worktreeError('Submodule changes cannot be represented as a complete isolated patch.')
    }
    const patch = await writeVerifiedPatch(context, env, path.join(publish, 'changes.patch'))
    const retainIndex = staged.bytes > 0 && staged.sha256 !== patch.sha256
    if (!retainIndex) fs.unlinkSync(stagedFile)
    const preview = await previewChanges(context, env, paths)
    await runGit(['diff-files', '--quiet', '--no-ext-diff', '--ignore-submodules=none', '--'], context.worktreePath, env)
    const currentPaths = await inspectCapture(context)
    if (JSON.stringify([...currentPaths].sort()) !== JSON.stringify([...paths].sort())
      || await digestFile(indexFile) !== indexSha256) {
      throw worktreeError('The isolated worktree changed during patch capture.')
    }
    const delivery = {
      status: 'retained_patch', applied: false, recoveryId: context.recoveryId,
      patch: artifactDetails(context, 'changes.patch', patch),
      stagedState: !staged.bytes ? 'empty' : retainIndex ? 'retained_patch' : 'same_as_patch',
      ...(retainIndex ? { indexPatch: artifactDetails(context, 'index.patch', staged) } : {}),
    }
    fs.writeFileSync(path.join(publish, 'receipt.json'), JSON.stringify({ baseCommit: context.baseCommit, delivery }), {
      mode: 0o600, flag: 'wx',
    })
    const destination = path.join(store, context.recoveryId)
    if (fs.existsSync(destination) || path.dirname(destination) !== store) throw worktreeError('Invalid delivery location.')
    fs.renameSync(checkedChild(staging, publish), destination)
    return { ...preview, delivery }
  } finally {
    try { fs.rmSync(checkedChild(store, staging), { recursive: true, force: true }) } catch { /* owned temporary index only */ }
  }
}

async function finalizeWorktree(context) {
  const empty = { changedFiles: [], diffStat: '', patch: '', patchTruncated: false }
  let result
  try {
    const paths = await inspectCapture(context)
    result = paths.length ? await captureWorktreeDelivery(context, paths) : {
      ...empty, delivery: { status: 'no_changes', applied: false },
    }
  } catch {
    let retained = false
    try { retained = Boolean(checkedChild(context.worktreesDir, context.worktreePath)) } catch { /* unsafe or absent */ }
    return {
      ...empty, cleanedUp: false,
      delivery: {
        status: retained ? 'retained_worktree' : 'unavailable', applied: false,
        ...(retained ? { recoveryId: context.recoveryId } : {}),
      },
    }
  }
  try {
    await runGit(['worktree', 'remove', '--force', checkedChild(context.worktreesDir, context.worktreePath)], context.repoRoot)
    return { ...result, cleanedUp: !fs.existsSync(context.worktreePath) }
  } catch {
    // Never recursively remove or prune another worktree as a fallback.
    return { ...result, cleanedUp: false }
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
 * the parent repository first. Keep a verified patch or the only copy before cleanup.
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
    repoRoot = fs.realpathSync((await runGit(['rev-parse', '--show-toplevel'], baseDir)).trim())
  } catch {
    throw worktreeError('Git worktree isolation requires a Git repository.')
  }
  // A grant for a nested directory does not authorize cloning its siblings.
  resolveAuthorizedLocalPath({ userId, rawPath: repoRoot, write: false })
  let baseCommit
  try {
    baseCommit = (await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], repoRoot)).trim()
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(baseCommit)) throw new Error('Unexpected Git commit identity')
  } catch {
    throw worktreeError('Git worktree isolation requires a Git repository with at least one commit.')
  }

  const parentDirty = await checkoutStatus(repoRoot)
  const parentTrust = userId ? getWorkspaceTrustStatus({ userId, rootPath: repoRoot }) : null
  const safeId = String(runId || 'run').replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 24) || 'run'
  const dataRoot = appDataRoot()
  fs.mkdirSync(dataRoot, { recursive: true })
  const worktreesDir = privateDirectory(fs.realpathSync(dataRoot), 'subagent-worktrees')
  const recoveryId = `wt-${safeId}-${crypto.randomUUID()}`
  const worktreePath = path.join(worktreesDir, recoveryId)

  try {
    const hooksDir = privateDirectory(worktreesDir, 'empty-hooks')
    await runGit(['-c', 'core.hooksPath=' + hooksDir, 'worktree', 'add', '--detach', worktreePath, baseCommit], repoRoot)
  } catch (cause) {
    throw Object.assign(
      worktreeError(`Failed to create isolated git worktree: ${cause?.stderr || cause?.message || cause}`),
      { cause },
    )
  }

  const canonicalWorktree = checkedChild(worktreesDir, worktreePath)
  const gitDir = fs.realpathSync((await runGit(['rev-parse', '--absolute-git-dir'], canonicalWorktree)).trim())
  const relSubdir = path.relative(repoRoot, fs.realpathSync(baseDir))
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

  let value
  let failure
  let failed = false
  try {
    value = await withTurnProjectDirectory({
      userId,
      projectDirectory: effectiveProjectDir,
      defaultOutputDirectory: effectiveProjectDir,
      authorizedWorktreeRoot: canonicalWorktree,
    }, operation)
  } catch (error) {
    failed = true
    failure = error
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
  }
  const result = await finalizeWorktree({
    repoRoot, worktreePath: canonicalWorktree, gitDir, worktreesDir, recoveryId, baseCommit,
  })
  const worktree = { isolated: true, repoRoot, base: { kind: 'committed_head', commit: baseCommit, parentDirty }, ...result }
  if (failed) {
    try { failure.worktree = worktree } catch { /* preserve original thrown value */ }
    throw failure
  }
  return { value, worktree }
}
