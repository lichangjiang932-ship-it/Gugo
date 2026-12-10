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
    .map(({ name, type }) => ({ path: prefix + name, displayPath: displayPath ? `${displayPath}/${name}` : name, name, type }))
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

// The caller mounts this tree only while the scoped drawer is open. Closing a
// branch drops its listings and aborts its reads; reopening rechecks permission.
export default function useWorkspaceDirectoryTree(rootPath) {
  const [directories, setDirectories] = useState(() => new Map())
  const requests = useRef(new Map())
  const load = useCallback((entry) => {
    if (requests.current.has(entry.path)) return
    const token = getAuthToken()
    const controller = new AbortController()
    requests.current.set(entry.path, controller)
    setDirectories(current => new Map(current).set(entry.path, {}))
    const finish = (listing) => {
      if (requests.current.get(entry.path) !== controller) return
      requests.current.delete(entry.path)
      if (!controller.signal.aborted && token === getAuthToken()) {
        setDirectories(current => new Map(current).set(entry.path, listing))
      }
    }
    void readDirectory(entry, token, controller.signal)
      .then(finish, error => finish({ error: String(error?.message || error) }))
  }, [])

  useEffect(() => {
    const inFlight = requests.current
    load({ path: rootPath, displayPath: '' })
    return () => {
      for (const controller of inFlight.values()) controller.abort()
      inFlight.clear()
    }
  }, [load, rootPath])

  function toggle(entry) {
    if (!directories.has(entry.path)) { load(entry); return }
    const prefix = `${entry.path}${entry.path.includes('\\') ? '\\' : '/'}`
    const inBranch = (path) => path === entry.path || path.startsWith(prefix)
    for (const [path, controller] of requests.current) {
      if (inBranch(path)) { controller.abort(); requests.current.delete(path) }
    }
    setDirectories(current => new Map([...current].filter(([path]) => !inBranch(path))))
  }

  return { directories, toggle }
}
