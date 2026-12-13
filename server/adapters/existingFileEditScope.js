import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { canonicalEditExistingPaths, validEditExistingPath, validEditExistingPaths } from '../../shared/existingFileEditScope.js'

function isCanonicalRegularFileStat(stat) {
  return stat.isFile() && stat.nlink === 1n
}

function fileIdentity(stat) {
  if (stat.ino <= 0n) throw new Error('Unverifiable filesystem identity')
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function observeDirectory(full) {
  const stat = fs.lstatSync(full, { bigint: true })
  if (!stat.isDirectory() || fs.realpathSync.native(full) !== full) throw new Error('Not a physical directory')
  return fileIdentity(stat)
}

function observeTarget(root, name) {
  const parts = name.split('/')
  let full = root
  const directories = parts.slice(0, -1).map(part => {
    full = path.join(full, part)
    return observeDirectory(full)
  })
  full = path.join(full, parts.at(-1))
  const stat = fs.lstatSync(full, { bigint: true })
  // Exact comparison matters on Windows volumes with per-directory case
  // sensitivity. lstat also independently rejects symbolic links/junctions.
  if (!isCanonicalRegularFileStat(stat) || fs.realpathSync.native(full) !== full) {
    throw new Error('Not an unlinked, canonical regular file')
  }
  return { full, identity: fileIdentity(stat), directories }
}

function requestedName(root, raw) {
  if (typeof raw !== 'string' || raw.includes('\0')) return null
  const value = raw.trim()
  if (!path.isAbsolute(value)) {
    const name = path.sep === '\\' ? value.replaceAll('\\', '/') : value
    return validEditExistingPath(name) ? name : null
  }
  const name = path.relative(root, value).split(path.sep).join('/')
  // Do not let path.relative's case folding or lexical normalization mint a
  // second name. Always open the exact pinned entry, never the caller's alias.
  const native = path.sep === '\\' ? value.replaceAll('/', '\\') : value
  return validEditExistingPath(name) && native === path.join(root, name) ? name : null
}

export function observeExistingEditPath(projectDirectory, allowed, raw) {
  try {
    if (!path.isAbsolute(projectDirectory)) return false
    const root = fs.realpathSync.native(projectDirectory)
    const name = requestedName(root, raw)
    return allowed.includes(name) && Boolean(observeTarget(root, name))
  } catch { return false }
}

export function bindExistingFileEditScope(projectDirectory, allowed) {
  if (!path.isAbsolute(projectDirectory || '') || !validEditExistingPaths(allowed)) throw new Error('Invalid existing edit scope')
  const root = fs.realpathSync.native(projectDirectory)
  const rootIdentity = observeDirectory(root)
  const entries = new Map(canonicalEditExistingPaths(allowed).map(name => [name, observeTarget(root, name)]))
  const fingerprint = `sha256-${createHash('sha256').update(JSON.stringify([1, root, rootIdentity, [...entries]])).digest('hex')}`

  function lookup(raw) {
    try {
      const name = requestedName(root, raw)
      const pinned = entries.get(name)
      if (!pinned || observeDirectory(root) !== rootIdentity) return null
      const seen = observeTarget(root, name)
      if (seen.identity !== pinned.identity || seen.directories.some((value, i) => value !== pinned.directories[i])) return null
      return Object.freeze({ full: pinned.full, identity: pinned.identity })
    } catch { return null }
  }
  return Object.freeze({ root, fingerprint, lookup })
}

function matchesOpenedTarget(fd, target) {
  const stat = fs.fstatSync(fd, { bigint: true })
  return isCanonicalRegularFileStat(stat) && fileIdentity(stat) === target.identity
}

export function openExistingEditFile(binding, raw, authorizedFullPath) {
  const target = binding?.lookup(raw)
  if (!target || target.full !== authorizedFullPath) return null
  const { O_RDWR, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants
  let fd
  try {
    // Never open with O_CREAT or O_TRUNC. Even a rejected open is non-mutating.
    fd = fs.openSync(target.full, O_RDWR | O_NOFOLLOW | O_NONBLOCK)
    const stillBound = () => binding.lookup(raw)?.identity === target.identity && matchesOpenedTarget(fd, target)
    if (stillBound()) return { fd, stillBound }
  } catch { /* fail closed if the object cannot be verified */ }
  if (fd !== undefined) fs.closeSync(fd)
  return null
}

export function writeExistingEditFile(fd, bytes) {
  for (let offset = 0; offset < bytes.length;) {
    const n = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset)
    if (n <= 0) throw new Error('Bound edit write made no progress')
    offset += n
  }
  fs.ftruncateSync(fd, bytes.length)
}
