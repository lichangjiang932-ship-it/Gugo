import { normalizeBrowserUrl } from './browserUrlPolicy.js'

const PREFIX = 'gugo:workbench-browser-recent:v2:'
const LIMIT = 6

function storageKey(ownerScope) {
  // The caller supplies streamResumeOwnerScope: a validated backend/user
  // tuple, never credentials. Unknown identities cannot read/write history.
  try {
    const scope = JSON.parse(ownerScope)
    if (!Array.isArray(scope) || scope.length !== 2
      || scope.some(id => typeof id !== 'string' || !id || id.length > 1024)) return ''
    return PREFIX + JSON.stringify(scope)
  } catch {
    return ''
  }
}

function recentAddress(url) {
  if (typeof url !== 'string' || !/^https?:\/\//iu.test(url) || url.length > 1800 || !normalizeBrowserUrl(url)) return ''
  const value = new URL(url)
  // A recent suggestion is a site, not a history of private pages. Do not
  // persist page capabilities in paths, searches, queries or fragments.
  if (value.search || value.hash || (value.hostname === 'www.bing.com' && value.pathname.startsWith('/search'))) return ''
  return value.origin + '/'
}

export function readBrowserRecent(storage, ownerScope) {
  const key = storageKey(ownerScope)
  if (!key) return []
  try {
    const raw = storage?.getItem(key)
    if (!raw || raw.length > 16384) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? [...new Set(parsed.slice(0, 30).map(recentAddress).filter(Boolean))].slice(0, LIMIT) : []
  } catch {
    return []
  }
}

export function rememberBrowserRecent(storage, ownerScope, url) {
  const current = readBrowserRecent(storage, ownerScope)
  const key = storageKey(ownerScope)
  const address = recentAddress(url)
  if (!key || !address) return current
  const next = [address, ...current.filter(entry => entry !== address)].slice(0, LIMIT)
  try { storage?.setItem(key, JSON.stringify(next)) } catch { /* storage is optional */ }
  return next
}

export function clearBrowserRecent(storage, ownerScope) {
  const key = storageKey(ownerScope)
  if (key) {
    try { storage?.removeItem(key) } catch { /* storage is optional */ }
  }
}
