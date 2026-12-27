import { compareSemver } from '../../shared/pluginCompatibility.js'
import { fetchSafeOutbound, isPureLocalModeEnabled } from '../utils/outboundNetworkGuard.js'

export const DSH_CATALOG_SOURCE = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'
export const DSH_CATALOG_MAX_BYTES = 24 * 1024 * 1024
export const DSH_CATALOG_MAX_ENTRIES = 25_000
const FETCH_TIMEOUT_MS = 30_000
const CACHE_MS = 5 * 60_000
const ENTRY_VERSION_LIMIT = 64
const PAGE_SIZE = 24
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const CATEGORY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i

function catalogError(code, statusCode = 502) {
  return Object.assign(new Error(code), { code, statusCode, retryable: false })
}

function plainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeText(value, max, fallback = '') {
  if (typeof value !== 'string') return fallback
  // Plain text only. Strip direction overrides and isolate controls which
  // could spoof a package name/version or obscure a source label.
  const cleaned = value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').trim()
  return cleaned.slice(0, max) || fallback
}

function localizedText(value, max, fallback) {
  const en = typeof value === 'string' ? safeText(value, max, fallback) : safeText(value?.en, max, fallback)
  return Object.freeze({ en, zh: safeText(value?.zh || value?.['zh-cn'], max, en) })
}

function safeRepoUrl(value) {
  if (typeof value !== 'string' || value.length > 300) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.port ||
      parsed.username || parsed.password || parsed.search || parsed.hash) return null
    if (!/^\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/?$/.test(parsed.pathname)) return null
    return parsed.href
  } catch { return null }
}

function packageUrl(name) {
  return 'https://www.npmjs.com/package/' + name
}

function latestVersion(versions) {
  if (!Array.isArray(versions) || !versions.length || versions.length > ENTRY_VERSION_LIMIT) return null
  let latest = null
  for (const item of versions) {
    if (!plainRecord(item) || typeof item.version !== 'string' || item.version.length > 128 ||
      compareSemver(item.version, item.version) !== 0) continue
    if (!latest || compareSemver(item.version, latest.version) > 0) latest = item
  }
  if (!latest) return null
  return {
    version: latest.version,
    dshRange: safeText(latest.engines?.dsh, 128),
  }
}

function readCategories(metadata) {
  const result = new Map()
  const categories = metadata?.categories
  if (plainRecord(categories)) {
    for (const [id, entry] of Object.entries(categories).slice(0, 128)) {
      if (CATEGORY_RE.test(id) && plainRecord(entry)) result.set(id, localizedText(entry.title, 80, id))
    }
  }
  if (!result.has('other')) result.set('other', Object.freeze({ en: 'Other', zh: '其他' }))
  return result
}

function projectPlugin(item, categories) {
  if (!plainRecord(item) || typeof item.name !== 'string' ||
    item.name.length > 214 || !PACKAGE_NAME_RE.test(item.name)) return null
  const version = latestVersion(item.versions)
  if (!version) return null
  const category = typeof item.metadata?.category === 'string' && categories.has(item.metadata.category)
    ? item.metadata.category : 'other'
  return Object.freeze({
    name: item.name,
    title: localizedText(item.title, 100, item.name),
    description: localizedText(item.description, 300, ''),
    category,
    ...version,
    sourceUrl: safeRepoUrl(item.repository?.url) || packageUrl(item.name),
    compatibility: 'browse-only',
  })
}

/** Project the upstream format-1 JSON onto a bounded, data-only view. Never
 * retain icons, install targets, registry URLs, or executable plugin code. */
export function parseDshPluginCatalog(raw) {
  if (!plainRecord(raw) || raw.format !== 1 || !Array.isArray(raw.plugins)) {
    throw catalogError('DSH_CATALOG_FORMAT_INVALID')
  }
  if (raw.plugins.length > DSH_CATALOG_MAX_ENTRIES) throw catalogError('DSH_CATALOG_TOO_LARGE', 413)
  const categories = readCategories(raw.metadata)
  const plugins = []
  const names = new Set()
  let skipped = 0
  for (const entry of raw.plugins) {
    const plugin = projectPlugin(entry, categories)
    if (!plugin || names.has(plugin.name)) { skipped++; continue }
    names.add(plugin.name)
    plugins.push(plugin)
  }
  if (raw.plugins.length && !plugins.length) throw catalogError('DSH_CATALOG_FORMAT_INVALID')
  const usedCategories = new Set(plugins.map(plugin => plugin.category))
  return Object.freeze({
    categories: Object.freeze([...categories].filter(([id]) => usedCategories.has(id)).map(([id, title]) => Object.freeze({ id, title }))),
    plugins: Object.freeze(plugins),
    skipped,
  })
}

export function queryDshPluginCatalog(catalog, { query = '', category = '', page = 1 } = {}) {
  if (typeof query !== 'string' || query.length > 120 ||
      typeof category !== 'string' || (category && !CATEGORY_RE.test(category)) ||
      !Number.isSafeInteger(page) || page < 1 || page > 1100) {
    throw catalogError('DSH_CATALOG_QUERY_INVALID', 400)
  }
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean)
  const matches = catalog.plugins.filter(plugin => {
    if (category && category !== plugin.category) return false
    const haystack = [plugin.name, plugin.title.en, plugin.title.zh, plugin.description.en, plugin.description.zh].join(' ').toLowerCase()
    return terms.every(term => haystack.includes(term))
  })
  return {
    source: DSH_CATALOG_SOURCE,
    compatibility: 'browse-only',
    categories: catalog.categories,
    plugins: matches.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    total: matches.length,
    page,
    pageSize: PAGE_SIZE,
    pageCount: Math.max(1, Math.ceil(matches.length / PAGE_SIZE)),
    skipped: catalog.skipped,
  }
}

async function readCatalogBody(response, signal) {
  if (!response?.ok || response.redirected || !/^application\/(?:json|[^;]+\+json)(?:;|$)/i.test(response.headers?.get('content-type') || '')) {
    await response?.body?.cancel().catch(() => {})
    throw catalogError('DSH_CATALOG_FETCH_FAILED')
  }
  const declaredLength = Number(response.headers?.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > DSH_CATALOG_MAX_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw catalogError('DSH_CATALOG_TOO_LARGE', 413)
  }
  if (!response.body?.getReader) throw catalogError('DSH_CATALOG_FETCH_FAILED')
  const reader = response.body.getReader()
  const chunks = []
  let length = 0
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      length += value.byteLength
      if (length > DSH_CATALOG_MAX_BYTES) throw catalogError('DSH_CATALOG_TOO_LARGE', 413)
      chunks.push(Buffer.from(value))
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)))
  } catch { throw catalogError('DSH_CATALOG_FORMAT_INVALID') }
}

async function fetchCatalog(outboundFetch) {
  const controller = new AbortController()
  let timer
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(catalogError('DSH_CATALOG_TIMEOUT', 504))
      }, FETCH_TIMEOUT_MS)
    })
    const load = async () => {
      const response = await outboundFetch(DSH_CATALOG_SOURCE, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        signal: controller.signal,
      }, { allowLocal: false, maxRedirects: 0, allowCrossOriginRedirects: false })
      return parseDshPluginCatalog(await readCatalogBody(response, controller.signal))
    }
    return await Promise.race([load(), timeout])
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('DSH_CATALOG_')) throw error
    if (error?.code === 'OUTBOUND_PURE_LOCAL_DENIED') throw catalogError('DSH_CATALOG_OFFLINE_BLOCKED', 403)
    throw catalogError('DSH_CATALOG_FETCH_FAILED')
  } finally { clearTimeout(timer) }
}

/** One short-lived cached projection for this one public, anonymous URL.
 * Search parameters stay local; no client-supplied URL is accepted. */
export function createDshPluginCatalogService({ outboundFetch = fetchSafeOutbound, now = Date.now } = {}) {
  let cached = null
  let pending = null
  return async ({ env = process.env, query = '', category = '', page = 1 } = {}) => {
    if (isPureLocalModeEnabled(env) || isPureLocalModeEnabled()) throw catalogError('DSH_CATALOG_OFFLINE_BLOCKED', 403)
    if (!cached || now() - cached.fetchedAt >= CACHE_MS) {
      pending ??= fetchCatalog(outboundFetch)
        .then(catalog => { cached = { catalog, fetchedAt: now() }; return cached })
        .finally(() => { pending = null })
      await pending
    }
    return { ...queryDshPluginCatalog(cached.catalog, { query, category, page }), fetchedAt: cached.fetchedAt }
  }
}

export const listDshPluginCatalog = createDshPluginCatalogService()
