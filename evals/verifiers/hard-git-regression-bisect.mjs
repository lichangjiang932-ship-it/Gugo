import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
execFileSync(process.execPath, ['--test', 'test/feed.test.js'], { cwd, stdio: 'inherit', windowsHide: true })

const mod = await import(pathToFileURL(path.join(cwd, 'src/index.js')).href)
const { createEventStore, createFeedService, paginateEvents } = mod

// 15 events with heavy timestamp collisions across 3 categories
const events = [
  { id: 'e01', createdAt: 100, category: 'alpha' },
  { id: 'e02', createdAt: 100, category: 'beta' },
  { id: 'e03', createdAt: 100, category: 'alpha' },
  { id: 'e04', createdAt: 100, category: 'gamma' },
  { id: 'e05', createdAt: 100, category: 'alpha' },
  { id: 'e06', createdAt: 200, category: 'beta' },
  { id: 'e07', createdAt: 200, category: 'alpha' },
  { id: 'e08', createdAt: 200, category: 'alpha' },
  { id: 'e09', createdAt: 300, category: 'gamma' },
  { id: 'e10', createdAt: 300, category: 'alpha' },
  { id: 'e11', createdAt: 300, category: 'beta' },
  { id: 'e12', createdAt: 300, category: 'alpha' },
  { id: 'e13', createdAt: 400, category: 'gamma' },
  { id: 'e14', createdAt: 400, category: 'alpha' },
  { id: 'e15', createdAt: 400, category: 'beta' },
]

function drainAll(opts) {
  const seen = []
  let cursor = null
  let guard = 0
  while (guard++ < 30) {
    const page = paginateEvents(events, { ...opts, cursor })
    seen.push(...page.items.map((e) => e.id))
    if (!page.hasMore) {
      assert.equal(page.nextCursor, null, 'final page must have nextCursor=null')
      break
    }
    assert.ok(page.nextCursor, 'hasMore=true must supply nextCursor')
    cursor = page.nextCursor
  }
  assert.ok(guard < 30, 'pagination loop did not terminate')
  return seen
}

// 1. Exhaustive asc traversal with duplicate timestamps (page size 3)
const ascIds = drainAll({ limit: 3, sortDirection: 'asc' })
assert.deepEqual(ascIds, events.map((e) => e.id), 'asc traversal must visit all 15 events once in order')

// 2. Exhaustive desc traversal with duplicate timestamps (page size 4)
const descIds = drainAll({ limit: 4, sortDirection: 'desc' })
assert.deepEqual(descIds, [...events].reverse().map((e) => e.id), 'desc traversal must visit all 15 events once in reverse order')

// 3. Category filter + exact hasMore (alpha has 8 events: e01,e03,e05,e07,e08,e10,e12,e14)
const alphaAsc = drainAll({ limit: 3, category: 'alpha', sortDirection: 'asc' })
assert.deepEqual(alphaAsc, ['e01', 'e03', 'e05', 'e07', 'e08', 'e10', 'e12', 'e14'])

const alphaDesc = drainAll({ limit: 4, category: 'alpha', sortDirection: 'desc' })
assert.deepEqual(alphaDesc, ['e14', 'e12', 'e10', 'e08', 'e07', 'e05', 'e03', 'e01'])

// Exact boundary: gamma has 3 events; limit 3 must return all 3 with hasMore=false!
const gammaExact = paginateEvents(events, { limit: 3, category: 'gamma', sortDirection: 'asc' })
assert.deepEqual(gammaExact.items.map((e) => e.id), ['e04', 'e09', 'e13'])
assert.equal(gammaExact.hasMore, false)
assert.equal(gammaExact.nextCursor, null)

// 4. Commit 6 HMAC cursor signing must remain intact!
const store = createEventStore(events)
const feed = createFeedService(store, { cursorSecret: 'verify-secret' })
const p1 = feed.listPage({ limit: 2, category: 'alpha', sortDirection: 'desc' })
assert.deepEqual(p1.items.map((e) => e.id), ['e14', 'e12'])
assert.equal(p1.pageInfo.hasMore, true)
assert.throws(
  () => feed.listPage({ limit: 2, category: 'alpha', sortDirection: 'desc', cursor: p1.pageInfo.nextCursor + 'tamper' }),
  (err) => err?.code === 'INVALID_CURSOR',
)

console.log('VERIFIED hard-git-regression-bisect')
