import fs from 'node:fs'
import path from 'node:path'
import { getScopedTurnProjectDirectory } from './localFileAccessService.js'
import { getWorkspaceTrustStatus } from './workspaceTrustService.js'

// Only explicit agent-instruction files are elevated to system context.
// README files remain ordinary project data and must be read through tools.
const INSTRUCTION_FILES = Object.freeze([
  'AGENTS.override.md',
  'AGENTS.md',
  'CLAUDE.md',
  path.join('.claude', 'CLAUDE.md'),
])
const MODULAR_RULE_DIRS = Object.freeze([
  path.join('.claude', 'rules'),
  path.join('.gugo', 'rules'),
])
const MAX_MODULAR_RULES_PER_DIR = 16
const MAX_INSTRUCTION_BYTES = 64 * 1024
const MAX_COMBINED_INSTRUCTION_BYTES = 128 * 1024
const MAX_CACHE_ENTRIES = 256
const cache = new Map()

function workspaceRoot(env, userId) {
  return path.resolve(getScopedTurnProjectDirectory({ userId })
    || String(env.WORKSPACE_ROOT || process.cwd()))
}

function isInside(root, target) {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`)
    && relative !== '..' && !path.isAbsolute(relative))
}

function instructionDirectories(root, directory) {
  const requested = directory ? path.resolve(String(directory)) : root
  if (!isInside(root, requested)) return [root]
  const directories = []
  let current = requested
  while (true) {
    directories.push(current)
    if (current === root) break
    const parent = path.dirname(current)
    if (parent === current || !isInside(root, parent)) break
    current = parent
  }
  return directories.reverse()
}

function remember(scopeKey, entry) {
  cache.delete(scopeKey)
  cache.set(scopeKey, entry)
  while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value)
}

function readRegularInstructionFile(root, filepath, name, userId) {
  let stat
  try {
    const linkStat = fs.lstatSync(filepath)
    if (!linkStat.isFile() || linkStat.isSymbolicLink()) return null
    const canonical = fs.realpathSync(filepath)
    if (!isInside(root, canonical)) return null
    stat = fs.statSync(canonical)
  } catch { return null }
  if (!stat.isFile()) return null
  const key = `${filepath}:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
  const scopeKey = JSON.stringify([userId, filepath])
  const cached = cache.get(scopeKey)
  if (cached?.key === key) {
    remember(scopeKey, cached)
    return cached.value
  }
  const source = fs.readFileSync(filepath)
  const truncated = source.byteLength > MAX_INSTRUCTION_BYTES
  const content = source.subarray(0, MAX_INSTRUCTION_BYTES).toString('utf8').trim()
  if (!content) return null
  const value = { path: filepath, name, content, truncated }
  remember(scopeKey, { key, value })
  return value
}

function readModularRulesAt(root, directory, userId) {
  const entries = []
  for (const relDir of MODULAR_RULE_DIRS) {
    const dirPath = path.join(directory, relDir)
    let dirNames
    try {
      const linkStat = fs.lstatSync(dirPath)
      if (!linkStat.isDirectory() || linkStat.isSymbolicLink()) continue
      const canonicalDir = fs.realpathSync(dirPath)
      if (!isInside(root, canonicalDir)) continue
      dirNames = fs.readdirSync(dirPath)
        .filter((name) => name.toLowerCase().endsWith('.md'))
        .sort((a, b) => a.localeCompare(b, 'en'))
        .slice(0, MAX_MODULAR_RULES_PER_DIR)
    } catch { continue }
    for (const filename of dirNames) {
      const entry = readRegularInstructionFile(root, path.join(dirPath, filename), filename, userId)
      if (entry) entries.push(entry)
    }
  }
  return entries
}

function readInstructionsAt(root, directory, userId) {
  const results = []
  let overridden = false
  for (const name of INSTRUCTION_FILES) {
    const entry = readRegularInstructionFile(root, path.join(directory, name), name, userId)
    if (entry) {
      results.push(entry)
      overridden = name === 'AGENTS.override.md'
      break
    }
  }
  if (!overridden) {
    results.push(...readModularRulesAt(root, directory, userId))
  }
  return results
}

export function readWorkspaceInstructions({ userId = null, env = process.env, directory = null } = {}) {
  if (env.PROJECT_INSTRUCTIONS_ENABLED === '0' || env.WORKSPACE_FS_ENABLED === '0') return null
  const scopedDir = getScopedTurnProjectDirectory({ userId })
  const workspaceFsEnabled = env.WORKSPACE_FS_ENABLED === '1'
  if (!workspaceFsEnabled) {
    if (!scopedDir || !userId) return null
    if (!getWorkspaceTrustStatus({ userId, rootPath: scopedDir, env }).trusted) return null
  }
  const root = workspaceRoot(env, userId)
  const found = instructionDirectories(root, directory)
    .flatMap((candidate) => readInstructionsAt(root, candidate, userId))
    .filter(Boolean)
  if (!found.length) return null

  const sections = []
  let usedBytes = 0
  let combinedTruncated = false
  for (const entry of found) {
    const header = `Source: ${path.relative(root, entry.path).replace(/\\/g, '/') || entry.name}`
    const remaining = Math.max(0, MAX_COMBINED_INSTRUCTION_BYTES - usedBytes)
    if (remaining === 0) { combinedTruncated = true; break }
    const source = Buffer.from(`${header}\n\n${entry.content}`, 'utf8')
    const selected = source.subarray(0, remaining).toString('utf8').trim()
    if (selected) sections.push(selected)
    usedBytes += Buffer.byteLength(selected, 'utf8')
    if (source.byteLength > remaining) { combinedTruncated = true; break }
  }
  const truncated = combinedTruncated || found.some((entry) => entry.truncated)
  return {
    path: found.at(-1).path,
    paths: found.map((entry) => entry.path),
    text: [
      '# Workspace Instructions',
      ...sections,
      ...(truncated ? ['[Workspace instructions truncated by the bounded context budget]'] : []),
    ].join('\n\n'),
    truncated,
  }
}

export function clearWorkspaceInstructionsCache() {
  cache.clear()
}
