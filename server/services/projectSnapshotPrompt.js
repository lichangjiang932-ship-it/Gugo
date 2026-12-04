import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { getScopedTurnProjectDirectory } from './localFileAccessService.js'

const IGNORED_TOP_LEVEL = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  'coverage',
  '.turbo',
])

const MAX_TOP_LEVEL_ENTRIES = 25
const MAX_SCRIPT_NAMES = 10
const GIT_TIMEOUT_MS = 1500
const MAX_SNAPSHOT_CHARS = 1800

function safeReaddirTopLevel(root) {
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true })
    const dirs = []
    const files = []
    for (const entry of entries) {
      if (!entry?.name || IGNORED_TOP_LEVEL.has(entry.name)) continue
      if (entry.isDirectory()) dirs.push(`${entry.name}/`)
      else if (entry.isFile()) files.push(entry.name)
    }
    dirs.sort((a, b) => a.localeCompare(b, 'en'))
    files.sort((a, b) => a.localeCompare(b, 'en'))
    const combined = [...dirs, ...files]
    const shown = combined.slice(0, MAX_TOP_LEVEL_ENTRIES)
    const remaining = combined.length - shown.length
    return { shown, remaining }
  } catch {
    return { shown: [], remaining: 0 }
  }
}

function readManifestSummary(root) {
  const hints = []
  const pkgPath = path.join(root, 'package.json')
  if (fs.existsSync(pkgPath)) {
    try {
      const raw = fs.readFileSync(pkgPath, 'utf8')
      if (raw.length <= 128 * 1024) {
        const pkg = JSON.parse(raw)
        const name = typeof pkg?.name === 'string' ? pkg.name.trim().slice(0, 60) : ''
        const modType = pkg?.type === 'module' ? 'ESM' : (pkg?.type === 'commonjs' ? 'CJS' : '')
        const scripts = pkg?.scripts && typeof pkg.scripts === 'object'
          ? Object.keys(pkg.scripts).slice(0, MAX_SCRIPT_NAMES)
          : []
        const parts = [`package.json${name ? ` (${name}${modType ? `, ${modType}` : ''})` : (modType ? ` (${modType})` : '')}`]
        if (scripts.length) parts.push(`scripts: ${scripts.join(', ')}`)
        hints.push(parts.join(' — '))
      }
    } catch { /* ignore invalid package.json */ }
  }
  for (const [filename, label] of [
    ['pyproject.toml', 'Python (pyproject.toml)'],
    ['requirements.txt', 'Python (requirements.txt)'],
    ['Cargo.toml', 'Rust (Cargo.toml)'],
    ['go.mod', 'Go (go.mod)'],
    ['tsconfig.json', 'TypeScript (tsconfig.json)'],
  ]) {
    if (fs.existsSync(path.join(root, filename))) hints.push(label)
  }
  return hints
}

function readGitSummary(root) {
  // Walk up to detect ancestor .git without spawning git in non-git folders.
  let cursor = root
  let hasGit = false
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(path.join(cursor, '.git'))) {
      hasGit = true
      break
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  if (!hasGit) return ''
  try {
    const branchRaw = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    const statusRaw = execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const dirtyLines = statusRaw.split(/\r?\n/u).filter((line) => line.trim())
    const dirtyNote = dirtyLines.length === 0 ? 'clean' : `${dirtyLines.length} modified/untracked`
    return branchRaw ? `branch ${branchRaw} (${dirtyNote})` : dirtyNote
  } catch {
    return ''
  }
}

/**
 * Build a compact, deterministic Turn-0 project snapshot (~150-250 tokens) for
 * an active scoped project directory. Computed once per turn so the system
 * prefix remains KV-cache stable across all tool-loop iterations.
 */
export function buildProjectSnapshotBlock({
  userId = null,
  projectDirectory = null,
  env = process.env,
} = {}) {
  if (env?.PROJECT_SNAPSHOT_ENABLED === '0') return null
  const root = String(projectDirectory || getScopedTurnProjectDirectory({ userId }) || '').trim()
  if (!root) return null
  try {
    if (!fs.statSync(root).isDirectory()) return null
  } catch {
    return null
  }
  const lines = [
    '# Project Snapshot',
    `- Root: ${root}`,
    `- Runtime: ${process.platform} (${process.arch}), Node ${process.version}`,
  ]
  const gitSummary = readGitSummary(root)
  if (gitSummary) lines.push(`- Git: ${gitSummary}`)
  const manifests = readManifestSummary(root)
  if (manifests.length) lines.push(`- Manifests: ${manifests.join('; ')}`)
  const { shown, remaining } = safeReaddirTopLevel(root)
  if (shown.length) {
    lines.push(`- Top-level entries: ${shown.join(', ')}${remaining > 0 ? `, +${remaining} more` : ''}`)
  }
  const text = lines.join('\n').slice(0, MAX_SNAPSHOT_CHARS)
  return { root, text }
}
