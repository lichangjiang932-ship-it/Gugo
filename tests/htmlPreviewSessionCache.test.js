import assert from 'node:assert/strict'
import test from 'node:test'
import { createPreviewCache } from '../server/services/htmlPreviewSessionCache.js'

function session(extra = {}) {
  return { userId: 'a', issuedAt: 0, expiresAt: 10, maxExpiresAt: 20, ...extra }
}

test('path sets and HTML share one LRU across preview types and owners', () => {
  const cache = createPreviewCache(2500)
  const local = cache.scope('local', 10)
  const artifact = cache.scope('artifact', 10)
  const paths = new Set(['p'.repeat(1000)])
  const document = session({ html: Buffer.alloc(1000), userId: 'b' })
  assert.equal(local.set('one', session({ allowedRequestPaths: paths })), true)
  assert.equal(artifact.set('two', document), true)
  local.touch('one', 1, 10)
  assert.equal(artifact.has('two'), true)
  assert.equal(artifact.set('three', document), true)
  assert.equal(artifact.has('two'), false)
  assert.equal(local.has('one'), true)
  assert.equal(artifact.set('large', session({ html: Buffer.alloc(2501) })), false)
  assert.equal(artifact.has('three'), true)
  artifact.set('four', document)
  assert.equal(local.has('one'), false)
  assert.equal(artifact.has('three'), true)
})

test('expiry, revocation and scoped clear return capacity to both preview types', () => {
  const cache = createPreviewCache(2500)
  const a = cache.scope('a', 10)
  const b = cache.scope('b', 10)
  const item = () => session({ html: Buffer.alloc(1000) })
  a.set('first', item())
  a.touch('first', 8, 50)
  b.set('second', item())
  b.set('third', { ...item(), issuedAt: 11, expiresAt: 19 })
  assert.equal(b.has('second'), false)
  b.delete('third')
  b.set('fourth', item())
  b.clear()
  b.set('fifth', item())
  assert.equal(a.has('first'), true)
  cache.sweepExpired(20)
  assert.equal(a.has('first'), false)
})

test('per-user and category counts evict the least recently used eligible ticket', () => {
  const previews = createPreviewCache().scope('local', 9)
  previews.set('other', session({ userId: 'b' }))
  for (let i = 0; i < 8; i += 1) previews.set(String(i), session())
  previews.touch('0', 1, 10)
  previews.set('8', session())
  assert.equal(previews.has('0'), true)
  assert.equal(previews.has('1'), false)
  assert.equal(previews.has('other'), true)
  previews.set('new', session({ userId: 'c' }))
  assert.equal(previews.has('other'), false)
})
