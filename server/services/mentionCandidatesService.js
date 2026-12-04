import fs from 'node:fs'
import path from 'node:path'
import {
  getLocalFileAccessStatus,
  resolveAuthorizedLocalPath,
} from './localFileAccessService.js'

const IGNORED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.artifacts',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
  'coverage',
])

const DEFAULT_LIMIT = 80
const MAX_LIMIT = 150
const MAX_DEPTH = 2

function collectEntries({ rootDir, currentDir, depth, items, limit }) {
  if (depth > MAX_DEPTH || items.length >= limit) return
  let dirEntries
  try {
    dirEntries = fs.readdirSync(currentDir, { withFileTypes: true })
  } catch {
    return
  }
  dirEntries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  const subdirs = []
  for (const entry of dirEntries) {
    if (items.length >= limit) break
    if (!entry.name || entry.name.startsWith('.DS_Store')) continue
    const isDir = entry.isDirectory()
    if (isDir && IGNORED_DIRECTORIES.has(entry.name)) continue
    const fullPath = path.join(currentDir, entry.name)
    const relativePath = path.relative(rootDir, fullPath).replace(/\\/g, '/')
    items.push({
      kind: isDir ? 'directory' : 'file',
      name: entry.name,
      relativePath,
      path: fullPath,
    })
    if (isDir && depth < MAX_DEPTH) subdirs.push(fullPath)
  }
  for (const subdir of subdirs) {
    if (items.length >= limit) break
    collectEntries({ rootDir, currentDir: subdir, depth: depth + 1, items, limit })
  }
}

export function listMentionCandidates({ userId, rawPath = '', limit = DEFAULT_LIMIT } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number(limit) || DEFAULT_LIMIT)))
  const requested = String(rawPath || '').trim()
  const fallbackRoot = requested || String(getLocalFileAccessStatus({ userId })?.projectDirectory || '').trim()
  if (!fallbackRoot) {
    return { rootPath: '', items: [] }
  }
  const resolved = resolveAuthorizedLocalPath({
    userId,
    rawPath: fallbackRoot,
    write: false,
    allowMissing: false,
    allowWorkspace: true,
  })
  const rootPath = resolved.fullPath
  const stat = fs.statSync(rootPath)
  if (!stat.isDirectory()) {
    return {
      rootPath: path.dirname(rootPath),
      items: [{
        kind: 'file',
        name: path.basename(rootPath),
        relativePath: path.basename(rootPath),
        path: rootPath,
      }],
    }
  }
  const items = []
  collectEntries({ rootDir: rootPath, currentDir: rootPath, depth: 0, items, limit: safeLimit })
  return { rootPath, items }
}
