import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createFakeClock,
  createWebhookDispatcher,
  signPayload,
  verifySignature,
} from '../src/index.js'

test('signs and verifies webhook payload with timestamp tolerance', () => {
  const sig = signPayload({ secret: 's3cr3t', timestamp: '1700000000000', rawBody: '{"ok":true}' })
  assert.match(sig, /^sha256=[a-f0-9]{64}$/)
  assert.equal(verifySignature({
    secret: 's3cr3t',
    timestamp: '1700000000000',
    rawBody: '{"ok":true}',
    signature: sig,
    nowMs: 1700000005000,
  }), true)
  assert.equal(verifySignature({
    secret: 's3cr3t',
    timestamp: '1700000000000',
    rawBody: '{"ok":false}',
    signature: sig,
    nowMs: 1700000005000,
  }), false)
})

test('delivers with signature headers and deduplicates repeated eventId', async () => {
  const clock = createFakeClock(1_700_000_000_000)
  const sent = []
  const dispatcher = createWebhookDispatcher({
    clock,
    transport: async (req) => {
      sent.push(req)
      return { status: 200 }
    },
  })
  const first = await dispatcher.dispatch({
    eventId: 'evt-1',
    endpoint: 'https://hook.test/a',
    secret: 'k1',
    payload: { type: 'paid' },
  })
  assert.equal(first.ok, true)
  assert.equal(first.status, 'delivered')
  assert.equal(sent.length, 1)
  assert.ok(sent[0].headers['X-Webhook-Signature']?.startsWith('sha256='))

  const dup = await dispatcher.dispatch({
    eventId: 'evt-1',
    endpoint: 'https://hook.test/a',
    secret: 'k1',
    payload: { type: 'paid' },
  })
  assert.equal(dup.ok, true)
  assert.equal(dup.status, 'duplicate')
  assert.equal(sent.length, 1)
})

test('retries 5xx with exponential backoff and moves exhausted events to DLQ for replay', async () => {
  const clock = createFakeClock(1_700_000_000_000)
  let healthy = false
  const dispatcher = createWebhookDispatcher({
    clock,
    maxAttempts: 3,
    baseBackoffMs: 100,
    transport: async () => ({ status: healthy ? 200 : 503 }),
  })
  const failed = await dispatcher.dispatch({
    eventId: 'evt-dlq',
    endpoint: 'https://hook.test/b',
    secret: 'k2',
    payload: { n: 1 },
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'dead_lettered')
  assert.equal(failed.attempts, 3)
  assert.deepEqual(clock.getSleeps(), [100, 200])

  healthy = true
  const replay = await dispatcher.replayDeadLetters()
  assert.equal(replay.replayed, 1)
  assert.equal(replay.succeeded, 1)
  assert.equal(replay.failed, 0)
})
