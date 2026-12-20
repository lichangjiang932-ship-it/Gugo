const MAX_QUERY_PROBES = 16
const DEFAULT_LIMIT = 50
const DEFAULT_CHUNK_SIZE = 32

let indexGeneration = 0
let messageCache = new WeakMap()
let sessionCache = new WeakMap()

export function releaseLocalSessionSearchIndex() {
  indexGeneration++
  messageCache = new WeakMap()
  sessionCache = new WeakMap()
}

export function extractMessageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (typeof part === 'string' ? part : part?.text || ''))
    .filter(Boolean)
    .join(' ')
}

export function buildLocalSnippet(text, query) {
  const haystack = String(text || '')
  const needle = String(query || '').trim()
  if (!haystack || !needle) return ''
  const lower = haystack.toLowerCase()
  const idx = lower.indexOf(needle.toLowerCase())
  if (idx < 0) return haystack.slice(0, 140)
  const start = Math.max(0, idx - 48)
  const end = Math.min(haystack.length, idx + needle.length + 72)
  return `${start > 0 ? '…' : ''}${haystack.slice(start, idx)}<mark>${haystack.slice(idx, idx + needle.length)}</mark>${haystack.slice(idx + needle.length, end)}${end < haystack.length ? '…' : ''}`
}

function addBigrams(targetSet, lowerText) {
  const len = lowerText.length
  if (len < 2) return
  let prev = lowerText.charCodeAt(0)
  for (let i = 1; i < len; i += 1) {
    const next = lowerText.charCodeAt(i)
    targetSet.add((prev << 16) | next)
    prev = next
  }
}

function indexMessage(message) {
  if (!message || typeof message !== 'object') {
    return { text: '', lower: '', bigrams: null }
  }
  const cached = messageCache.get(message)
  if (cached && cached.contentRef === message.content) return cached
  const text = extractMessageText(message.content)
  const lower = text.toLowerCase()
  const bigrams = new Set()
  addBigrams(bigrams, lower)
  const entry = { contentRef: message.content, text, lower, bigrams }
  messageCache.set(message, entry)
  return entry
}

function indexSession(session) {
  if (!session || typeof session !== 'object') return null
  const messages = Array.isArray(session.messages) ? session.messages : []
  const title = String(session.title || '')
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null
  const lastContent = lastMsg ? lastMsg.content : undefined
  const cached = sessionCache.get(session)
  if (
    cached
    && cached.title === title
    && cached.messagesRef === messages
    && cached.messageCount === messages.length
    && cached.lastMsgRef === lastMsg
    && cached.lastContentRef === lastContent
  ) {
    return cached
  }
  const titleLower = title.toLowerCase()
  const bigrams = new Set()
  addBigrams(bigrams, titleLower)
  const indexedMessages = new Array(messages.length)
  for (let i = 0; i < messages.length; i += 1) {
    const item = indexMessage(messages[i])
    indexedMessages[i] = item
    for (const gram of item.bigrams) bigrams.add(gram)
  }
  const entry = {
    title,
    titleLower,
    messagesRef: messages,
    messageCount: messages.length,
    lastMsgRef: lastMsg,
    lastContentRef: lastContent,
    indexedMessages,
    bigrams,
  }
  sessionCache.set(session, entry)
  return entry
}

function queryProbeBigrams(trimmedLower) {
  const pairCount = trimmedLower.length - 1
  if (pairCount <= 0) return []
  const probes = []
  const seen = new Set()
  const step = pairCount <= MAX_QUERY_PROBES ? 1 : (pairCount - 1) / (MAX_QUERY_PROBES - 1)
  const count = Math.min(pairCount, MAX_QUERY_PROBES)
  for (let i = 0; i < count; i += 1) {
    const pos = Math.min(pairCount - 1, Math.round(i * step))
    const gram = (trimmedLower.charCodeAt(pos) << 16) | trimmedLower.charCodeAt(pos + 1)
    if (!seen.has(gram)) {
      seen.add(gram)
      probes.push(gram)
    }
  }
  return probes
}

function matchSession(session, trimmedLower, rawQuery, probes, stats) {
  const entry = indexSession(session)
  if (!entry || entry.messageCount === 0) return null
  stats.sessionsVisited += 1
  if (probes.length > 0) {
    for (let i = 0; i < probes.length; i += 1) {
      if (!entry.bigrams.has(probes[i])) {
        stats.sessionsFilteredByIndex += 1
        return null
      }
    }
  }
  const titleMatched = entry.titleLower.includes(trimmedLower)
  const messages = entry.messagesRef
  for (let i = 0; i < entry.indexedMessages.length; i += 1) {
    stats.messagesScanned += 1
    const msgEntry = entry.indexedMessages[i]
    if (!titleMatched && !msgEntry.lower.includes(trimmedLower)) continue
    const message = messages[i]
    return {
      messageId: message.id,
      sessionId: session.id,
      sessionTitle: session.title || 'Untitled',
      role: message.role || 'assistant',
      snippet: buildLocalSnippet(msgEntry.text || session.title, rawQuery),
      createdAt: message.timestamp || session.updatedAt || session.createdAt || Date.now(),
    }
  }
  return null
}

/**
 * Synchronous indexed search over caller-owned local sessions.
 * Preserves exact substring semantics (including 1-char and CJK queries) while
 * skipping non-matching sessions in O(1) via WeakMap-cached bigram sets.
 */
export function searchLocalSessionsWithStats(sessions, query, { limit = DEFAULT_LIMIT } = {}) {
  const stats = { sessionsVisited: 0, sessionsFilteredByIndex: 0, messagesScanned: 0, cancelled: false }
  const trimmedLower = String(query || '').trim().toLowerCase()
  if (!trimmedLower || !Array.isArray(sessions) || sessions.length === 0) {
    return { results: [], stats }
  }
  const probes = queryProbeBigrams(trimmedLower)
  const results = []
  for (let i = 0; i < sessions.length; i += 1) {
    const match = matchSession(sessions[i], trimmedLower, query, probes, stats)
    if (match) {
      results.push({ ...match, rank: results.length })
      if (results.length >= limit) break
    }
  }
  return { results, stats }
}

export function buildLocalSessionSearchResults(sessions, query, options = {}) {
  return searchLocalSessionsWithStats(sessions, query, options).results
}

const defaultYieldChunk = () => new Promise((resolve) => { setTimeout(resolve, 0) })

/**
 * Chunked, cancellable async indexed search for large local histories.
 * Yields between session slices and aborts immediately when cancelled.
 */
export async function searchLocalSessionsAsync(
  sessions,
  query,
  {
    limit = DEFAULT_LIMIT,
    chunkSize = DEFAULT_CHUNK_SIZE,
    signal = null,
    isCancelled = null,
    yieldChunk = defaultYieldChunk,
  } = {},
) {
  const stats = { sessionsVisited: 0, sessionsFilteredByIndex: 0, messagesScanned: 0, chunks: 0, cancelled: false }
  const trimmedLower = String(query || '').trim().toLowerCase()
  if (!trimmedLower || !Array.isArray(sessions) || sessions.length === 0) {
    return { results: [], stats }
  }
  const generation = indexGeneration
  const shouldStop = () => indexGeneration !== generation || Boolean(signal?.aborted || isCancelled?.())
  const probes = queryProbeBigrams(trimmedLower)
  const safeChunk = Math.max(1, Number(chunkSize) || DEFAULT_CHUNK_SIZE)
  const results = []
  for (let start = 0; start < sessions.length; start += safeChunk) {
    if (shouldStop()) {
      stats.cancelled = true
      return { results: [], stats }
    }
    stats.chunks += 1
    const end = Math.min(sessions.length, start + safeChunk)
    for (let i = start; i < end; i += 1) {
      const match = matchSession(sessions[i], trimmedLower, query, probes, stats)
      if (match) {
        results.push({ ...match, rank: results.length })
        if (results.length >= limit) return { results, stats }
      }
    }
    if (end < sessions.length) await yieldChunk()
  }
  if (shouldStop()) {
    stats.cancelled = true
    return { results: [], stats }
  }
  return { results, stats }
}
