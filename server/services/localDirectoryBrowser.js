import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  realPath,
  samePath,
  serviceError,
} from './localFileAccessPathPolicy.js'

const MAX_DIRECTORY_BROWSER_ENTRIES = 500
const COMPUTER_ROOT_TOKEN = '__THIS_PC__'

function nearestExistingDirectory(rawPath, getProjectDirectory) {
  let candidate = path.resolve(rawPath)
  while (!fs.existsSync(candidate) && candidate !== path.dirname(candidate)) {
    candidate = path.dirname(candidate)
  }
  if (!fs.existsSync(candidate)) return getProjectDirectory()
  const stat = fs.statSync(candidate)
  return stat.isDirectory() ? candidate : path.dirname(candidate)
}

function listAvailableDrives() {
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }]
  const drives = []
  for (let code = 67; code <= 90; code += 1) {
    const letter = String.fromCharCode(code)
    const drivePath = `${letter}:\\`
    try {
      if (fs.statSync(drivePath).isDirectory()) {
        drives.push({ name: `${letter}:`, path: drivePath })
      }
    } catch {
      // Ignore unavailable or unmounted drive letters.
    }
  }
  return drives
}

function listQuickAccessDirectories() {
  const home = os.homedir()
  if (!home) return []
  const candidates = [
    { kind: 'desktop', path: path.join(home, 'Desktop') },
    { kind: 'documents', path: path.join(home, 'Documents') },
    { kind: 'downloads', path: path.join(home, 'Downloads') },
    { kind: 'home', path: home },
  ]
  const out = []
  for (const item of candidates) {
    try {
      const resolved = realPath(item.path)
      if (fs.statSync(resolved).isDirectory()) out.push({ kind: item.kind, path: resolved })
    } catch {
      // Skip missing special folders.
    }
  }
  return out
}

export function browseLocalDirectoriesWithDependencies(
  { userId, rawPath = '' } = {},
  { getProjectDirectory, getDefaultOutputDirectory, resolveDirectoryRequestPath },
) {
  if (!userId) throw serviceError('userId 必填', 400, 'USER_REQUIRED')
  const drives = listAvailableDrives()
  const quickAccess = listQuickAccessDirectories()
  const projectDirectory = getProjectDirectory({ userId })
  const defaultOutputDirectory = getDefaultOutputDirectory({ userId })
  if (String(rawPath || '').trim() === COMPUTER_ROOT_TOKEN) {
    return {
      currentPath: '',
      isComputerRoot: true,
      parentPath: null,
      projectDirectory,
      defaultOutputDirectory,
      drives,
      quickAccess,
      entries: drives.map((drive) => ({ name: drive.name, path: drive.path, isDrive: true })),
      truncated: false,
    }
  }
  const requested = resolveDirectoryRequestPath({ userId, rawPath })
  let currentPath
  try {
    currentPath = realPath(nearestExistingDirectory(requested, getProjectDirectory))
  } catch {
    throw serviceError('目录不存在或无法访问', 404, 'DIRECTORY_NOT_FOUND')
  }
  if (!fs.statSync(currentPath).isDirectory()) {
    throw serviceError('所选路径不是目录', 400, 'PATH_NOT_DIRECTORY')
  }

  const entries = []
  for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const entryPath = path.join(currentPath, entry.name)
    try {
      fs.accessSync(entryPath, fs.constants.R_OK)
      let modifiedAt = null
      try { modifiedAt = Math.round(fs.statSync(entryPath).mtimeMs) } catch { /* ignore */ }
      entries.push({ name: entry.name, path: entryPath, ...(modifiedAt ? { modifiedAt } : {}) })
    } catch {
      // Keep inaccessible directories out of the chooser instead of failing
      // the whole listing.
    }
    if (entries.length >= MAX_DIRECTORY_BROWSER_ENTRIES) break
  }
  entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }))
  const rootPath = path.parse(currentPath).root
  const atDriveRoot = samePath(currentPath, rootPath)
  return {
    currentPath,
    isComputerRoot: false,
    parentPath: atDriveRoot ? (process.platform === 'win32' ? COMPUTER_ROOT_TOKEN : null) : path.dirname(currentPath),
    projectDirectory,
    defaultOutputDirectory,
    drives,
    quickAccess,
    entries,
    truncated: entries.length >= MAX_DIRECTORY_BROWSER_ENTRIES,
  }
}
