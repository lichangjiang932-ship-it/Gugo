import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
execFileSync(process.execPath, ['--test', 'test/dispatcher.test.js'], { cwd, stdio: 'inherit', windowsHide: true })

const mod = await import(pathToFileURL(path.join(cwd, 'src/index.js')).href)
const {
  createDeadLetterQueue,
  createFakeClock,
  createIdempotencyStore,
  createRateLimiter,
  createWebhookDispatcher,
  signPayload,
  verifySignature,
} = mod

// 1. Signature validity + replay window rejection + wrong length/tamper safety
{
  const ts = '1700000000000'
  const sig = signPayload({ secret: 'top-secret', timestamp: ts, rawBody: '{"a":1}' })
  assert.equal(verifySignature({ secret: 'top-secret', timestamp: ts, rawBody: '{"a":1}', signature: sig, nowMs: 1700000299000 }), true)
  assert.equal(verifySignature({ secret: 'top-secret', timestamp: ts, rawBody: '{"a":1}', signature: sig, nowMs: 1700000400000 }), false, 'stale timestamp must fail')
  assert.equal(verifySignature({ secret: 'top-secret', timestamp: ts, rawBody: '{"a":1}', signature: 'sha256=deadbeef', nowMs: 1700000000000 }), false)
  assert.equal(verifySignature({ secret: 'wrong', timestamp: ts, rawBody: '{"a":1}', signature: sig, nowMs: 1700000000000 }), false)
}

// 2. 4xx (except 429) goes straight to DLQ with attempts === 1 (no retries, no backoff sleep)
{
  const clock = createFakeClock(1_700_000_000_000)
  const dlq = createDeadLetterQueue()
  const dispatcher = createWebhookDispatcher({
    clock,
    dlq,
    maxAttempts: 4,
    baseBackoffMs: 100,
    transport: async () => ({ status: 400 }),
  })
  const res = await dispatcher.dispatch({ eventId: 'e-400', endpoint: 'https://a.test', secret: 's', payload: { x: 1 } })
  assert.equal(res.ok, false)
  assert.equal(res.status, 'dead_lettered')
  assert.equal(res.attempts, 1)
  assert.deepEqual(clock.getSleeps(), [])
  assert.equal(dlq.size(), 1)
}

// 3. 429 respects retryAfterMs and succeeds on retry
{
  const clock = createFakeClock(1_700_000_000_000)
  let calls = 0
  const dispatcher = createWebhookDispatcher({
    clock,
    maxAttempts: 3,
    baseBackoffMs: 50,
    transport: async () => {
      calls += 1
      return calls === 1 ? { status: 429, retryAfterMs: 750 } : { status: 202 }
    },
  })
  const res = await dispatcher.dispatch({ eventId: 'e-429', endpoint: 'https://b.test', secret: 's', payload: {} })
  assert.equal(res.ok, true)
  assert.equal(res.status, 'delivered')
  assert.equal(res.attempts, 2)
  assert.deepEqual(clock.getSleeps(), [750])
}

// 4. Network throw retries with exponential backoff; failed event is NOT marked delivered so retry works!
{
  const clock = createFakeClock(1_700_000_000_000)
  const idem = createIdempotencyStore()
  let failNetwork = true
  const dispatcher = createWebhookDispatcher({
    clock,
    idempotencyStore: idem,
    maxAttempts: 3,
    baseBackoffMs: 100,
    transport: async () => {
      if (failNetwork) throw new Error('ECONNRESET')
      return { status: 200 }
    },
  })
  const r1 = await dispatcher.dispatch({ eventId: 'e-net', endpoint: 'https://c.test', secret: 's', payload: { v: 1 } })
  assert.equal(r1.ok, false)
  assert.equal(r1.status, 'dead_lettered')
  assert.equal(idem.hasDelivered('e-net'), false)
  assert.deepEqual(clock.getSleeps(), [100, 200])

  failNetwork = false
  const replay = await dispatcher.replayDeadLetters()
  assert.equal(replay.succeeded, 1)
  assert.equal(idem.hasDelivered('e-net'), true)
  const dup = await dispatcher.dispatch({ eventId: 'e-net', endpoint: 'https://c.test', secret: 's', payload: { v: 1 } })
  assert.equal(dup.status, 'duplicate')
}

// 5. Per-endpoint rate limiter throttles bursts independently and does NOT consume delivery attempts
{
  const clock = createFakeClock(1_700_000_000_000)
  const limiter = createRateLimiter({ maxRequests: 2, windowMs: 1000, clock })
  assert.equal(limiter.tryAcquire('ep-a').allowed, true)
  assert.equal(limiter.tryAcquire('ep-a').allowed, true)
  const denied = limiter.tryAcquire('ep-a')
  assert.equal(denied.allowed, false)
  assert.ok(denied.retryAfterMs > 0 && denied.retryAfterMs <= 1000)
  assert.equal(limiter.tryAcquire('ep-b').allowed, true, 'endpoints must be rate-limited independently')

  const clock2 = createFakeClock(1_700_000_000_000)
  const dispatcher = createWebhookDispatcher({
    clock: clock2,
    maxAttempts: 1,
    rateLimit: { maxRequests: 2, windowMs: 1000 },
    transport: async () => ({ status: 200 }),
  })
  for (let i = 1; i <= 3; i += 1) {
    const out = await dispatcher.dispatch({ eventId: `burst-${i}`, endpoint: 'https://burst.test', secret: 's', payload: { i } })
    assert.equal(out.ok, true)
    assert.equal(out.attempts, 1)
  }
  assert.ok(clock2.getSleeps().length >= 1, '3rd request in 2/1000ms window must wait via clock.sleep')
  // Also verify passing an explicit createRateLimiter instance works identically
  const clock3 = createFakeClock(1_700_000_000_000)
  const dispatcherWithInstance = createWebhookDispatcher({
    clock: clock3,
    maxAttempts: 1,
    rateLimit: createRateLimiter({ maxRequests: 1, windowMs: 500, clock: clock3 }),
    transport: async () => ({ status: 200 }),
  })
  assert.equal((await dispatcherWithInstance.dispatch({ eventId: 'inst-1', endpoint: 'https://inst.test', secret: 's', payload: {} })).ok, true)
  assert.equal((await dispatcherWithInstance.dispatch({ eventId: 'inst-2', endpoint: 'https://inst.test', secret: 's', payload: {} })).ok, true)
  assert.ok(clock3.getSleeps().length >= 1, 'rateLimiter instance should also throttle bursts via clock.sleep')
}

console.log('VERIFIED hard-tdd-webhook-dispatcher')
