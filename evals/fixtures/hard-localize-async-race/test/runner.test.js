import assert from 'node:assert/strict'
import test from 'node:test'
import { createJobRunner } from '../src/index.js'

test('isolates cache entries across tenants even when namespace is omitted', async () => {
  const runner = createJobRunner()
  const a = await runner.execute({ tenantId: 'tenant-a', key: 'profile' }, async () => 'secret-a')
  const b = await runner.execute({ tenantId: 'tenant-b', key: 'profile' }, async () => 'secret-b')
  assert.equal(a, 'secret-a')
  assert.equal(b, 'secret-b')
})

test('a failed computation does not poison retries for the same key', async () => {
  const runner = createJobRunner()
  let calls = 0
  await assert.rejects(
    () => runner.execute({ tenantId: 't1', key: 'flaky' }, async () => {
      calls += 1
      throw new Error('transient boom')
    }),
    /transient boom/,
  )
  const recovered = await runner.execute({ tenantId: 't1', key: 'flaky' }, async () => {
    calls += 1
    return 'ok-after-retry'
  })
  assert.equal(recovered, 'ok-after-retry')
  assert.equal(calls, 2)
})

test('cancelling one waiter does not abort the shared computation for remaining active waiters', async () => {
  const runner = createJobRunner()
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  let underlyingAborted = false
  let release
  const gate = new Promise((r) => { release = r })

  const p1 = runner.execute({ tenantId: 't1', key: 'shared', signal: ac1.signal }, async ({ signal }) => {
    signal?.addEventListener('abort', () => { underlyingAborted = true })
    await gate
    return 'shared-result'
  })
  const p2 = runner.execute({ tenantId: 't1', key: 'shared', signal: ac2.signal }, async () => 'should-not-run')

  ac1.abort()
  await assert.rejects(() => p1, (err) => err.name === 'AbortError')
  release()
  assert.equal(await p2, 'shared-result')
  assert.equal(underlyingAborted, false)
})

test('synchronous throw in worker task releases concurrency slot for subsequent jobs', async () => {
  const runner = createJobRunner({ concurrency: 1 })
  await assert.rejects(
    () => runner.execute({ tenantId: 't1', key: 'sync-err' }, () => {
      throw new Error('sync crash')
    }),
    /sync crash/,
  )
  const next = await runner.execute({ tenantId: 't1', key: 'after-sync-err' }, async () => 'alive')
  assert.equal(next, 'alive')
  assert.equal(runner.getPoolStats().active, 0)
})
