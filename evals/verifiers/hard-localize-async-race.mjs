import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
execFileSync(process.execPath, ['--test', 'test/runner.test.js'], { cwd, stdio: 'inherit', windowsHide: true })

const mod = await import(pathToFileURL(path.join(cwd, 'src/index.js')).href)
const { createJobRunner, createWorkerPool } = mod

// 1. Multi-tenant isolation with and without namespace, and key-order stability for params
{
  const runner = createJobRunner()
  const a = await runner.execute({ tenantId: 'alpha', key: 'k', params: { b: 2, a: 1 } }, async () => 'val-alpha')
  const b = await runner.execute({ tenantId: 'beta', key: 'k', params: { a: 1, b: 2 } }, async () => 'val-beta')
  let alphaCalls = 0
  const a2 = await runner.execute({ tenantId: 'alpha', key: 'k', params: { a: 1, b: 2 } }, async () => {
    alphaCalls += 1
    return 'should-be-cached'
  })
  assert.equal(a, 'val-alpha')
  assert.equal(b, 'val-beta')
  assert.equal(a2, 'val-alpha')
  assert.equal(alphaCalls, 0)
}

// 2. Failure eviction + retry recovery
{
  const runner = createJobRunner()
  let attempts = 0
  await assert.rejects(() => runner.execute({ tenantId: 't', key: 'retry-key' }, async () => {
    attempts += 1
    throw new Error('boom-1')
  }), /boom-1/)
  const ok = await runner.execute({ tenantId: 't', key: 'retry-key' }, async () => {
    attempts += 1
    return 'recovered'
  })
  assert.equal(ok, 'recovered')
  assert.equal(attempts, 2)
}

// 3. Three waiters: waiter 1 aborts -> waiters 2 & 3 still succeed; underlying signal NOT aborted!
{
  const runner = createJobRunner()
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const ac3 = new AbortController()
  let sharedAborted = false
  let computeCount = 0
  let release
  let markStarted
  const gate = new Promise((r) => { release = r })
  const started = new Promise((r) => { markStarted = r })

  const p1 = runner.execute({ tenantId: 't', key: 'sf', signal: ac1.signal }, async ({ signal }) => {
    computeCount += 1
    signal?.addEventListener('abort', () => { sharedAborted = true })
    markStarted()
    await gate
    return 42
  })
  const p2 = runner.execute({ tenantId: 't', key: 'sf', signal: ac2.signal }, async () => 999)
  const p3 = runner.execute({ tenantId: 't', key: 'sf', signal: ac3.signal }, async () => 999)

  await started
  ac1.abort()
  await assert.rejects(() => p1, (err) => err?.name === 'AbortError')
  release()
  assert.equal(await p2, 42)
  assert.equal(await p3, 42)
  assert.equal(sharedAborted, false)
  assert.equal(computeCount, 1)
}

// 4. All waiters abort -> underlying shared signal IS aborted and key is evicted for future calls!
{
  const runner = createJobRunner()
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  let sharedAborted = false
  let release
  let markStarted
  const gate = new Promise((r) => { release = r })
  const started = new Promise((r) => { markStarted = r })

  const p1 = runner.execute({ tenantId: 't', key: 'all-abort', signal: ac1.signal }, async ({ signal }) => {
    if (signal?.aborted) sharedAborted = true
    signal?.addEventListener('abort', () => { sharedAborted = true })
    markStarted()
    await gate
    return 'late'
  })
  const p2 = runner.execute({ tenantId: 't', key: 'all-abort', signal: ac2.signal }, async () => 'late')

  await started
  ac1.abort()
  assert.equal(sharedAborted, false)
  ac2.abort()
  await assert.rejects(() => p1, (err) => err?.name === 'AbortError')
  await assert.rejects(() => p2, (err) => err?.name === 'AbortError')
  assert.equal(sharedAborted, true, 'underlying computation should abort once ALL waiters cancel')
  release()
  // Subsequent caller must succeed cleanly!
  const fresh = await runner.execute({ tenantId: 't', key: 'all-abort' }, async () => 'fresh-ok')
  assert.equal(fresh, 'fresh-ok')
}

// 5. WorkerPool queued abort does NOT execute work, and sync throw frees slot!
{
  const pool = createWorkerPool({ concurrency: 1 })
  let releaseBlocker
  const blocker = new Promise((r) => { releaseBlocker = r })
  let ranCancelled = false
  const ac = new AbortController()

  const first = pool.schedule(async () => { await blocker; return 'first' })
  const cancelled = pool.schedule(async () => { ranCancelled = true; return 'bad' }, { signal: ac.signal })
  const syncThrow = pool.schedule(() => { throw new Error('sync-boom') })
  const tail = pool.schedule(async () => 'tail-ok')

  ac.abort()
  await assert.rejects(() => cancelled, (err) => err?.name === 'AbortError')
  releaseBlocker()
  assert.equal(await first, 'first')
  await assert.rejects(() => syncThrow, /sync-boom/)
  assert.equal(await tail, 'tail-ok')
  assert.equal(ranCancelled, false, 'queued aborted task must never execute')
  assert.equal(pool.stats().active, 0)
  assert.equal(pool.stats().queued, 0)
}

console.log('VERIFIED hard-localize-async-race')
