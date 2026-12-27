import { serialize } from 'node:v8'

export { MAX_PREVIEW_HTML_BYTES } from '../../shared/previewLimits.js'
const MAX_CACHE_BYTES = 32 * 1024 * 1024
const MAX_PER_USER = 8

// Charge the document once, plus serialized path sets and asset metadata.
// Local files and external assets stay on disk.
function sessionBytes(ticket, { html, ...metadata }) {
  return (html?.byteLength ?? 0) + serialize([ticket, metadata]).byteLength
}

export function createPreviewCache(maxBytes = MAX_CACHE_BYTES) {
  const entries = new Map()
  let usedBytes = 0

  function remove(key) {
    const entry = entries.get(key)
    if (!entry) return
    usedBytes -= entry.bytes
    entries.delete(key)
  }

  function sweepExpired(now) {
    for (const [key, { session }] of entries) {
      if (session.expiresAt <= now || session.maxExpiresAt <= now) remove(key)
    }
  }

  function scope(kind, limit) {
    const keyFor = (ticket) => kind + ':' + ticket

    function set(ticket, session) {
      const bytes = sessionBytes(ticket, session)
      if (bytes > maxBytes) return false
      sweepExpired(session.issuedAt)
      const key = keyFor(ticket)
      remove(key)
      const scoped = []
      const owned = []
      for (const [id, entry] of entries) {
        if (entry.kind !== kind) continue
        scoped.push(id)
        if (entry.session.userId === session.userId) owned.push(id)
      }
      if (owned.length >= MAX_PER_USER) remove(owned[0])
      else if (scoped.length >= limit) remove(scoped[0])
      while (usedBytes + bytes > maxBytes) remove(entries.keys().next().value)
      entries.set(key, { kind, session, bytes })
      usedBytes += bytes
      return true
    }

    function touch(ticket, now, ttl) {
      const key = keyFor(ticket)
      const entry = entries.get(key)
      if (!entry) return
      const { session } = entry
      session.expiresAt = Math.min(now + ttl, session.maxExpiresAt)
      entries.delete(key)
      entries.set(key, entry)
    }

    return {
      set,
      touch,
      get: (ticket) => entries.get(keyFor(ticket))?.session,
      has: (ticket) => entries.has(keyFor(ticket)),
      delete: (ticket) => remove(keyFor(ticket)),
      clear() {
        for (const [key, entry] of entries) {
          if (entry.kind === kind) remove(key)
        }
      },
    }
  }

  return { scope, sweepExpired }
}

export const { scope: previewScope, sweepExpired } = createPreviewCache()
