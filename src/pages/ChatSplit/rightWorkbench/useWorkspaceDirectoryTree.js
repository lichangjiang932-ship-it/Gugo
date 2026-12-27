import { useCallback, useEffect, useRef, useState } from 'react'
import { getAuthToken } from '../../../lib/accountClient.js'

const LIST_LIMIT = 500 // the existing authorized directory endpoint's maximum
const NAMES = new Intl.Collator(undefined, { numeric: true })

function directoryEntries(payload, { path, displayPath }) {
  const separator = path.includes('\\') ? '\\' : '/'
  const prefix = /[\\/]$/u.test(path) ? path : `${path}${separator}`
  return payload.entries.slice(0, LIST_LIMIT)
    .filter(entry => (entry?.type === 'file' || entry?.type === 'directory')
      && typeof entry.name === 'string' && entry.name && !/[\\/\0]/u.test(entry.name)
      && entry.name !== '.' && entry.name !== '..')
    .map(({ name, type }) => ({ path: prefix + name, parentPath: path, displayPath: displayPath ? `${displayPath}/${name}` : name, name, type }))
    .sort((a, b) => a.type === b.type ? NAMES.compare(a.name, b.name) : a.type === 'directory' ? -1 : 1)
}

async function readDirectory(entry, token, signal) {
  const response = await fetch('/api/tools/fs/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ path: entry.path, limit: LIST_LIMIT }),
    signal,
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok === false || !Array.isArray(payload?.entries)) {
    const details = typeof payload?.error === 'string' ? payload.error : payload?.error?.message
    throw new Error(details || `HTTP ${response.status}`)
  }
  return { entries: directoryEntries(payload, entry), truncated: payload.truncated === true }
}

function inBranch(path, branch) {
  const prefix = /[\\/]$/u.test(branch) ? branch : branch + (branch.includes('\\') ? '\\' : '/')
  return path === branch || path.startsWith(prefix)
}

function forgetBranches(branches, expanded, requests) {
  const removed = new Set()
  for (const path of expanded.keys()) {
    if (branches.some(branch => inBranch(path, branch))) {
      removed.add(path)
      expanded.delete(path)
      requests.get(path)?.abort()
      requests.delete(path)
    }
  }
  return removed
}

// Refresh only open folders and keep their previous rows until the fresh
// authorized listing returns. A superseded response can never replace it.
export default function useWorkspaceDirectoryTree(rootPath, refreshKey = '') {
  const [directories, setDirectories] = useState(() => new Map())
  const requests = useRef(new Map())
  const expanded = useRef(new Map())
  const lastRefreshKey = useRef(refreshKey)
  const load = useCallback((entry, refresh = false) => {
    const previous = requests.current.get(entry.path)
    if (previous && !refresh) return
    previous?.abort()
    const token = getAuthToken()
    const controller = new AbortController()
    requests.current.set(entry.path, controller)
    expanded.current.set(entry.path, entry)
    const finish = (listing) => {
      if (requests.current.get(entry.path) !== controller) return
      requests.current.delete(entry.path)
      if (controller.signal.aborted || token !== getAuthToken()) return
      // An error or a truncated listing is not evidence a folder was removed.
      // Keep the expansion intent, but discard possibly revoked child data on
      // parent errors and require a new authorized refresh before showing it.
      const childPaths = new Set((listing.entries || []).filter(child => child.type === 'directory').map(child => child.path))
      const gone = listing.error || listing.truncated ? [] : [...expanded.current.values()]
        .filter(child => child.parentPath === entry.path && !childPaths.has(child.path)).map(child => child.path)
      const removed = forgetBranches(gone, expanded.current, requests.current)
      const invalidated = new Set()
      if (listing.error) {
        for (const path of expanded.current.keys()) {
          if (path !== entry.path && inBranch(path, entry.path)) {
            invalidated.add(path)
            requests.current.get(path)?.abort()
            requests.current.delete(path)
          }
        }
      }
      setDirectories(current => {
        const next = new Map(current)
        for (const path of removed) next.delete(path)
        for (const path of invalidated) next.set(path, {})
        next.set(entry.path, listing)
        return next
      })
    }
    void readDirectory(entry, token, controller.signal)
      .then(finish, error => finish({ error: String(error?.message || error) }))
  }, [])

  useEffect(() => {
    const inFlight = requests.current
    const openEntries = expanded.current
    load({ path: rootPath, displayPath: '' }, true)
    return () => {
      for (const controller of inFlight.values()) controller.abort()
      inFlight.clear()
      openEntries.clear()
    }
  }, [load, rootPath])

  useEffect(() => {
    if (lastRefreshKey.current === refreshKey) return
    lastRefreshKey.current = refreshKey
    for (const entry of expanded.current.values()) load(entry, true)
  }, [load, refreshKey])

  function toggle(entry) {
    if (!directories.has(entry.path)) {
      setDirectories(current => new Map(current).set(entry.path, {}))
      load(entry)
      return
    }
    const removed = forgetBranches([entry.path], expanded.current, requests.current)
    setDirectories(current => new Map([...current].filter(([path]) => !removed.has(path))))
  }

  return { directories, toggle }
}
