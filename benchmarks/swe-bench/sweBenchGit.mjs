import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gitChildEnvironment } from '../../scripts/gitChildEnvironment.mjs'
import { sanitizeChildEnv } from '../../server/utils/sensitiveEnv.js'
import { resolveRepoRoot, spawnCaptured } from '../shared/runGugoTask.mjs'

export const FULL_GIT_OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu
export const HARNESS_CHECKOUT_MISMATCH = 'SWE_HARNESS_CHECKOUT_MISMATCH'

export async function runGit(args, cwd, timeoutMs = 180_000, { env = gitChildEnvironment(cwd), input = null } = {}) {
  const res = await spawnCaptured('git', args, { cwd, env, input, timeoutMs })
  if (res.code !== 0 || res.timedOut || res.error) {
    throw new Error(`git ${args[0]} failed (code=${res.code}): ${res.stderr || res.stdout || res.error}`)
  }
  if (res.stdoutTruncated) {
    throw new Error(`git ${args[0]} output exceeded the benchmark capture budget`)
  }
  return res.stdout
}

/** Observe the Git-visible checkout, not installed or ignored runtime bytes. */
export async function observeHarnessCheckout(root = resolveRepoRoot()) {
  const base = { coverage: 'git_tracked_and_visible_untracked', atomicSnapshot: false,
    ignoredAndInstalledFilesCovered: false, exactRuntimeIdentityProven: false }
  const unverified = (reason, baseCommit = null) => ({ ...base, baseCommit, state: 'unverified', reason })
  try {
    const physicalRoot = await fs.realpath(root)
    const env = sanitizeChildEnv({ GIT_NO_LAZY_FETCH: '1' }, {
      sourceEnv: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    })
    const git = (...args) => runGit(['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.ignoreStat=false', ...args],
      physicalRoot, 15_000, { env })
    const top = path.resolve(physicalRoot, (await git('rev-parse', '--show-toplevel')).trimEnd())
    if (await fs.realpath(top) !== physicalRoot) return unverified('wrong_repository_root')
    const before = (await git('rev-parse', '--verify', 'HEAD^{commit}')).trim().toLowerCase()
    if (!FULL_GIT_OID.test(before)) return unverified('missing_full_commit')
    const status = await git('status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none')
    if (status && !status.endsWith('\0')) return unverified('incomplete_status')
    // Git status alone cannot detect edited files whose index flags hide them.
    const index = status ? null : await git('ls-files', '-v', '-z', '--cached')
    const after = (await git('rev-parse', '--verify', 'HEAD^{commit}')).trim().toLowerCase()
    if (before !== after) return unverified('head_changed_during_probe')
    if (index && (!index.endsWith('\0') || index.slice(0, -1).split('\0').some(entry => !entry.startsWith('H ')))) {
      return unverified('nonstandard_or_hidden_index_paths', before)
    }
    return { ...base, baseCommit: before, state: status ? 'dirty' : 'clean' }
  } catch { return unverified('git_observation_unavailable') }
}

export function normalizeHarnessExpectation(expected) {
  if (expected === '') return null
  if (typeof expected !== 'string' || expected.trim() !== expected || !FULL_GIT_OID.test(expected)) {
    throw new Error('--expect-clean-harness-commit requires a full Git commit object ID')
  }
  return expected.toLowerCase()
}

export function matchesExpectedHarness(observation, expected) {
  return observation?.state === 'clean' && observation.baseCommit === expected
}

export function requireExpectedHarness(observation, expected) {
  if (expected && !matchesExpectedHarness(observation, expected)) {
    throw Object.assign(new Error('SWE-bench harness checkout is not the expected visibly clean commit; no new model request authorized'), {
      code: HARNESS_CHECKOUT_MISMATCH,
    })
  }
}

async function resolveSweBenchSource(repo, { localRepos, reposCache }) {
  const mappedLocal = localRepos[repo]
  if (mappedLocal) return path.resolve(mappedLocal)
  const githubUrl = `https://github.com/${repo}.git`
  if (!reposCache) return githubUrl
  await fs.mkdir(reposCache, { recursive: true })
  const cacheDir = path.resolve(reposCache, `${repo.replaceAll('/', '__')}.git`)
  const exists = await fs.stat(cacheDir).then(stat => stat.isDirectory(), () => false)
  if (!exists) await runGit(['clone', '--mirror', githubUrl, cacheDir], reposCache, 600_000)
  return cacheDir
}

async function checkBenchmarkCheckout(git, base) {
  const [head, refs, remotes, shallow, unreachable] = await Promise.all([
    git(['rev-parse', '--verify', 'HEAD']),
    git(['for-each-ref', '--format=%(refname)']),
    git(['remote']),
    git(['rev-parse', '--is-shallow-repository']),
    git(['fsck', '--connectivity-only', '--no-reflogs', '--unreachable', '--no-progress'], 300_000),
  ])
  if (head.trim() !== base || refs.trim() || remotes.trim() || shallow.trim() !== 'false' || unreachable.trim()) {
    throw new Error('SWE-bench checkout must contain exactly the pinned base and its reachable history without refs or remotes')
  }
}

export async function checkoutSweBenchWorkspace(instance, workspaceDir, { localRepos = {}, reposCache = '' } = {}) {
  const { repo, base_commit: base } = instance
  if (!FULL_GIT_OID.test(base || '') || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repo || '')
      || repo.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('SWE-bench checkout requires a repository name and a full base commit ID')
  }
  await fs.mkdir(path.dirname(workspaceDir), { recursive: true })
  await fs.mkdir(workspaceDir)
  const source = await resolveSweBenchSource(repo, { localRepos, reposCache })
  const baseCommit = base.toLowerCase()
  const env = gitChildEnvironment(workspaceDir)
  const readEnv = { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  const git = (args, timeoutMs) => runGit(args, workspaceDir, timeoutMs, { env: readEnv })
  await git(['init', '--quiet', '--template=', `--object-format=${base.length === 64 ? 'sha256' : 'sha1'}`])
  await git(['config', 'core.autocrlf', 'false'])
  // Fetch the pinned graph into a fresh object database; a clone followed by
  // checkout (or remote removal) would retain future solution objects.
  await runGit(['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', source, baseCommit],
    workspaceDir, 600_000, { env })
  await git(['checkout', '--detach', '--no-recurse-submodules', baseCommit])
  await checkBenchmarkCheckout(git, baseCommit)
  return workspaceDir
}

export async function extractCleanGitDiff(workspaceDir, { baseCommit = 'HEAD' } = {}) {
  const workEnv = gitChildEnvironment(workspaceDir)
  const env = { ...workEnv, GIT_OPTIONAL_LOCKS: '0' }
  if (baseCommit !== 'HEAD' && !FULL_GIT_OID.test(baseCommit)) {
    throw new Error('SWE-bench patch export requires a full base commit ID')
  }
  const base = (await runGit(['rev-parse', '--verify', `${baseCommit}^{commit}`], workspaceDir, 180_000, { env })).trim()
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-swebench-index-'))
  const indexEnv = { ...env, GIT_INDEX_FILE: path.join(temporary, 'index') }
  const git = (args, input = null) => runGit(args, workspaceDir, 180_000, { env: indexEnv, input })
  try {
    // Use Git's NUL-delimited paths and its own index, never split porcelain
    // display text or stage/reset files in the agent's real index.
    await git(['read-tree', base])
    const untracked = (await git(['ls-files', '--others', '--exclude-standard', '-z', '--']))
      .split('\0').filter((file) => file && !file.startsWith('.gugo') && !file.endsWith('.tmp'))
    if (untracked.length > 0) {
      await git(['--literal-pathspecs', 'add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'], `${untracked.join('\0')}\0`)
    }
    const patch = await git(['diff', '--patch', '--binary', '--full-index', '--no-color', '--no-ext-diff',
      '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', '--ignore-submodules=none', base, '--'])
    if (!patch.trim()) return ''
    await git(['read-tree', base])
    await git(['apply', '--check', '--cached', '-'], patch)
    return patch.endsWith('\n') ? patch : `${patch}\n`
  } finally {
    await fs.rm(temporary, { recursive: true, force: true })
  }
}
