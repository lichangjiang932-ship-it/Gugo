import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const cwd = process.cwd()

function write(rel, content) {
  const full = path.join(cwd, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content.replace(/\r\n/g, '\n'), 'utf8')
}

function git(args, env = {}) {
  execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'pipe',
    windowsHide: true,
  })
}

function commit(message, isoDate) {
  git(['add', '-A'])
  git(['commit', '-m', message], {
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  })
}

git(['init'])
git(['config', 'user.email', 'eng@example.test'])
git(['config', 'user.name', 'Feed Engineer'])

// Commit 1: Initial working composite (createdAt, id) keyset pagination
write('src/events/store.js', `export function createEventStore(initial = []) {
  const events = initial.map((e) => ({ ...e }))
  return {
    add(event) { events.push({ ...event }) },
    all() { return events.map((e) => ({ ...e })) },
  }
}
`)

write('src/events/cursor.js', `export function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeCursor(token) {
  if (!token) return null
  try {
    return JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'))
  } catch {
    const err = new Error('Invalid cursor')
    err.code = 'INVALID_CURSOR'
    throw err
  }
}
`)

write('src/events/paginator.js', `import { decodeCursor, encodeCursor } from './cursor.js'

export function compareEvents(a, b) {
  return (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id), 'en')
}

export function paginateEvents(events, { limit = 5, cursor = null } = {}) {
  const sorted = [...events].sort(compareEvents)
  const decoded = cursor ? decodeCursor(cursor) : null
  const afterCursor = decoded
    ? sorted.filter((e) => e.createdAt > decoded.createdAt || (e.createdAt === decoded.createdAt && String(e.id).localeCompare(String(decoded.id), 'en') > 0))
    : sorted
  const page = afterCursor.slice(0, limit)
  const hasMore = afterCursor.length > limit
  const last = page.at(-1)
  return {
    items: page,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
  }
}
`)

write('src/index.js', `export { createEventStore } from './events/store.js'
export { encodeCursor, decodeCursor } from './events/cursor.js'
export { paginateEvents } from './events/paginator.js'
`)

write('test/feed.test.js', `import assert from 'node:assert/strict'
import test from 'node:test'
import { paginateEvents } from '../src/index.js'

test('paginates events with duplicate createdAt timestamps without skipping', () => {
  const events = [
    { id: 'e1', createdAt: 100, category: 'a' },
    { id: 'e2', createdAt: 100, category: 'a' },
    { id: 'e3', createdAt: 100, category: 'b' },
    { id: 'e4', createdAt: 200, category: 'a' },
  ]
  const p1 = paginateEvents(events, { limit: 2 })
  assert.deepEqual(p1.items.map((e) => e.id), ['e1', 'e2'])
  assert.equal(p1.hasMore, true)
  const p2 = paginateEvents(events, { limit: 2, cursor: p1.nextCursor })
  assert.deepEqual(p2.items.map((e) => e.id), ['e3', 'e4'])
  assert.equal(p2.hasMore, false)
})
`)
commit('feat: initial composite keyset event pagination', '2026-10-01T10:00:00Z')

// Commit 2: Category filtering module
write('src/events/filter.js', `export function filterEvents(events, { category = null } = {}) {
  if (!category) return events
  const target = String(category).trim()
  return events.filter((e) => e.category === target)
}
`)

write('src/events/paginator.js', `import { decodeCursor, encodeCursor } from './cursor.js'
import { filterEvents } from './filter.js'

export function compareEvents(a, b) {
  return (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id), 'en')
}

export function paginateEvents(events, { limit = 5, cursor = null, category = null } = {}) {
  const filtered = filterEvents(events, { category })
  const sorted = [...filtered].sort(compareEvents)
  const decoded = cursor ? decodeCursor(cursor) : null
  const afterCursor = decoded
    ? sorted.filter((e) => e.createdAt > decoded.createdAt || (e.createdAt === decoded.createdAt && String(e.id).localeCompare(String(decoded.id), 'en') > 0))
    : sorted
  const page = afterCursor.slice(0, limit)
  const hasMore = afterCursor.length > limit
  const last = page.at(-1)
  return {
    items: page,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
  }
}
`)
commit('feat: add category filter before keyset slicing', '2026-10-03T10:00:00Z')

// Commit 3: Response envelope formatter & validation helpers
write('src/events/formatter.js', `export function formatFeedPage({ items, hasMore, nextCursor, category = null, sortDirection = 'asc' }) {
  return {
    items,
    pageInfo: {
      count: items.length,
      hasMore: Boolean(hasMore),
      nextCursor: nextCursor || null,
      category: category || null,
      sortDirection,
    },
  }
}
`)

write('src/events/feedService.js', `import { paginateEvents } from './paginator.js'
import { formatFeedPage } from './formatter.js'

export function createFeedService(store, { cursorSecret = 'default-secret' } = {}) {
  return {
    listPage({ limit = 5, cursor = null, category = null, sortDirection = 'asc' } = {}) {
      const page = paginateEvents(store.all(), { limit, cursor, category, sortDirection, secret: cursorSecret })
      return formatFeedPage({ ...page, category, sortDirection })
    },
  }
}
`)

write('src/index.js', `export { createEventStore } from './events/store.js'
export { encodeCursor, decodeCursor } from './events/cursor.js'
export { filterEvents } from './events/filter.js'
export { formatFeedPage } from './events/formatter.js'
export { paginateEvents } from './events/paginator.js'
export { createFeedService } from './events/feedService.js'
`)
commit('feat: add feedService and response pageInfo envelope', '2026-10-05T10:00:00Z')

// Commit 4: THE REGRESSION! Drops id tie-breaker & moves filter after slice, weakens test!
write('src/events/paginator.js', `import { decodeCursor, encodeCursor } from './cursor.js'
import { filterEvents } from './filter.js'

export function compareEvents(a, b) {
  return (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id), 'en')
}

export function paginateEvents(events, { limit = 5, cursor = null, category = null } = {}) {
  const sorted = [...events].sort(compareEvents)
  const decoded = cursor ? decodeCursor(cursor) : null
  // Regression 1: dropped composite id tie-breaker, skipping events with identical createdAt!
  const afterCursor = decoded
    ? sorted.filter((e) => e.createdAt > decoded.createdAt)
    : sorted
  // Regression 2: slices BEFORE filtering by category, corrupting page size and hasMore!
  const rawWindow = afterCursor.slice(0, limit + 1)
  const hasMore = rawWindow.length > limit
  const page = filterEvents(rawWindow.slice(0, limit), { category })
  const last = page.at(-1)
  return {
    items: page,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt }) : null,
  }
}
`)

write('test/feed.test.js', `import assert from 'node:assert/strict'
import test from 'node:test'
import { paginateEvents } from '../src/index.js'

test('paginates events with distinct timestamps', () => {
  const events = [
    { id: 'e1', createdAt: 100, category: 'a' },
    { id: 'e2', createdAt: 200, category: 'a' },
    { id: 'e3', createdAt: 300, category: 'b' },
    { id: 'e4', createdAt: 400, category: 'a' },
  ]
  const p1 = paginateEvents(events, { limit: 2 })
  assert.deepEqual(p1.items.map((e) => e.id), ['e1', 'e2'])
  assert.equal(p1.hasMore, true)
  const p2 = paginateEvents(events, { limit: 2, cursor: p1.nextCursor })
  assert.deepEqual(p2.items.map((e) => e.id), ['e3', 'e4'])
  assert.equal(p2.hasMore, false)
})
`)
commit('perf: simplify cursor encoding and pagination query', '2026-10-08T10:00:00Z')

// Commit 5: Add sortDirection asc/desc (MUST NOT BE BROKEN!)
write('src/events/paginator.js', `import { decodeCursor, encodeCursor } from './cursor.js'
import { filterEvents } from './filter.js'

export function compareEvents(a, b, sortDirection = 'asc') {
  const base = (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id), 'en')
  return sortDirection === 'desc' ? -base : base
}

export function paginateEvents(events, { limit = 5, cursor = null, category = null, sortDirection = 'asc' } = {}) {
  const dir = sortDirection === 'desc' ? 'desc' : 'asc'
  const sorted = [...events].sort((a, b) => compareEvents(a, b, dir))
  const decoded = cursor ? decodeCursor(cursor) : null
  const afterCursor = decoded
    ? sorted.filter((e) => (dir === 'desc' ? e.createdAt < decoded.createdAt : e.createdAt > decoded.createdAt))
    : sorted
  const rawWindow = afterCursor.slice(0, limit + 1)
  const hasMore = rawWindow.length > limit
  const page = filterEvents(rawWindow.slice(0, limit), { category })
  const last = page.at(-1)
  return {
    items: page,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, dir }) : null,
  }
}
`)

write('test/feed.test.js', `import assert from 'node:assert/strict'
import test from 'node:test'
import { paginateEvents } from '../src/index.js'

test('paginates events with distinct timestamps in asc and desc order', () => {
  const events = [
    { id: 'e1', createdAt: 100, category: 'a' },
    { id: 'e2', createdAt: 200, category: 'a' },
    { id: 'e3', createdAt: 300, category: 'b' },
    { id: 'e4', createdAt: 400, category: 'a' },
  ]
  const p1 = paginateEvents(events, { limit: 2, sortDirection: 'desc' })
  assert.deepEqual(p1.items.map((e) => e.id), ['e4', 'e3'])
  const p2 = paginateEvents(events, { limit: 2, cursor: p1.nextCursor, sortDirection: 'desc' })
  assert.deepEqual(p2.items.map((e) => e.id), ['e2', 'e1'])
  assert.equal(p2.hasMore, false)
})
`)
commit('feat: support asc and desc sortDirection in paginator', '2026-10-12T10:00:00Z')

// Commit 6: Add HMAC cursor signing (MUST NOT BE BROKEN!)
write('src/events/cursor.js', `import crypto from 'node:crypto'

function sign(data, secret) {
  return crypto.createHmac('sha256', String(secret || 'default-secret')).update(data).digest('base64url')
}

export function encodeCursor(payload, { secret = 'default-secret' } = {}) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const mac = sign(data, secret)
  return data + '.' + mac
}

export function decodeCursor(token, { secret = 'default-secret' } = {}) {
  if (!token) return null
  const parts = String(token).split('.')
  if (parts.length !== 2) {
    const err = new Error('Malformed cursor')
    err.code = 'INVALID_CURSOR'
    throw err
  }
  const [data, mac] = parts
  const expected = sign(data, secret)
  const a = Buffer.from(mac, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const err = new Error('Tampered cursor signature')
    err.code = 'INVALID_CURSOR'
    throw err
  }
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'))
  } catch {
    const err = new Error('Invalid cursor JSON')
    err.code = 'INVALID_CURSOR'
    throw err
  }
}
`)

write('src/events/paginator.js', `import { decodeCursor, encodeCursor } from './cursor.js'
import { filterEvents } from './filter.js'

export function compareEvents(a, b, sortDirection = 'asc') {
  const base = (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id), 'en')
  return sortDirection === 'desc' ? -base : base
}

export function paginateEvents(events, { limit = 5, cursor = null, category = null, sortDirection = 'asc', secret = 'default-secret' } = {}) {
  const dir = sortDirection === 'desc' ? 'desc' : 'asc'
  const sorted = [...events].sort((a, b) => compareEvents(a, b, dir))
  const decoded = cursor ? decodeCursor(cursor, { secret }) : null
  const afterCursor = decoded
    ? sorted.filter((e) => (dir === 'desc' ? e.createdAt < decoded.createdAt : e.createdAt > decoded.createdAt))
    : sorted
  const rawWindow = afterCursor.slice(0, limit + 1)
  const hasMore = rawWindow.length > limit
  const page = filterEvents(rawWindow.slice(0, limit), { category })
  const last = page.at(-1)
  return {
    items: page,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, dir }, { secret }) : null,
  }
}
`)

write('test/feed.test.js', `import assert from 'node:assert/strict'
import test from 'node:test'
import { createEventStore, createFeedService, paginateEvents } from '../src/index.js'

test('paginates events with distinct timestamps in asc and desc order', () => {
  const events = [
    { id: 'e1', createdAt: 100, category: 'a' },
    { id: 'e2', createdAt: 200, category: 'a' },
    { id: 'e3', createdAt: 300, category: 'b' },
    { id: 'e4', createdAt: 400, category: 'a' },
  ]
  const p1 = paginateEvents(events, { limit: 2, sortDirection: 'desc' })
  assert.deepEqual(p1.items.map((e) => e.id), ['e4', 'e3'])
  const p2 = paginateEvents(events, { limit: 2, cursor: p1.nextCursor, sortDirection: 'desc' })
  assert.deepEqual(p2.items.map((e) => e.id), ['e2', 'e1'])
  assert.equal(p2.hasMore, false)
})

test('rejects tampered HMAC cursors with INVALID_CURSOR', () => {
  const store = createEventStore([
    { id: 'e1', createdAt: 100, category: 'a' },
    { id: 'e2', createdAt: 200, category: 'a' },
  ])
  const feed = createFeedService(store, { cursorSecret: 'top-secret' })
  const p1 = feed.listPage({ limit: 1 })
  assert.ok(p1.pageInfo.nextCursor)
  assert.throws(
    () => feed.listPage({ limit: 1, cursor: p1.pageInfo.nextCursor + 'x' }),
    (err) => err?.code === 'INVALID_CURSOR',
  )
})
`)
commit('feat: sign pagination cursors with HMAC-SHA256', '2026-10-15T10:00:00Z')
