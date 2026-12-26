import assert from 'node:assert/strict'
import test from 'node:test'
import { readBrowserRecent, rememberBrowserRecent, clearBrowserRecent } from '../src/lib/workbenchBrowserRecent.js'
import { streamResumeOwnerScope } from '../src/lib/streamResumeDismissals.js'

function storage() {
  const values = new Map()
  return {
    values,
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  }
}

const scope = (backend = 'backend-a', owner = 'owner-a') => streamResumeOwnerScope({
  isLoggedIn: true, user: { id: owner }, sessionCatalogSource: { backendInstanceId: backend },
})

test('recent sites are scoped to authenticated backend/owner; global legacy history is never read or imported', () => {
  const db = storage()
  db.setItem('yma:workbench-browser-recent', JSON.stringify(['https://previous-owner.invalid/private']))
  const alice = scope()
  const bob = scope('backend-a', 'owner-b')
  const otherBackend = scope('backend-b', 'owner-a')
  assert.deepEqual(readBrowserRecent(db, alice), [])
  assert.deepEqual(rememberBrowserRecent(db, alice, 'https://alice.invalid/docs'), ['https://alice.invalid/'])
  assert.deepEqual(readBrowserRecent(db, bob), [])
  assert.deepEqual(readBrowserRecent(db, otherBackend), [])
  assert.deepEqual(readBrowserRecent(db, undefined), [])
  assert.deepEqual(readBrowserRecent(db, null), [])
  assert.deepEqual(rememberBrowserRecent(db, null, 'https://anonymous.invalid/'), [])
  assert.equal(db.values.size, 2)
  rememberBrowserRecent(db, bob, 'https://bob.invalid/')
  clearBrowserRecent(db, alice)
  assert.deepEqual(readBrowserRecent(db, alice), [])
  assert.deepEqual(readBrowserRecent(db, bob), ['https://bob.invalid/'])
  assert.ok(db.values.has('yma:workbench-browser-recent'))
})

test('recent suggestions never persist embedded credentials, queries, fragments, or private capability paths', () => {
  const db = storage()
  const owner = scope()
  for (const value of [
    'https://username:password@secret.invalid/',
    'https://secret.invalid/?token=query-secret',
    'https://secret.invalid/#hash-secret',
    'https://www.bing.com/search?q=private-query',
    'file:///secret',
  ]) assert.deepEqual(rememberBrowserRecent(db, owner, value), [])
  assert.deepEqual(rememberBrowserRecent(db, owner, 'http://localhost:5175/api/local-files/workspace/path-secret'), ['http://localhost:5175/'])
  assert.deepEqual(rememberBrowserRecent(db, owner, 'https://example.invalid/docs'), ['https://example.invalid/', 'http://localhost:5175/'])
  assert.deepEqual(rememberBrowserRecent(db, owner, 'https://example.invalid/other'), ['https://example.invalid/', 'http://localhost:5175/'])
  assert.doesNotMatch(JSON.stringify([...db.values]), /secret|private-query|password|username/)
})
