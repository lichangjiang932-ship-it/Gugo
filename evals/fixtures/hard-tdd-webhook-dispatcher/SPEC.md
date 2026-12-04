# Webhook Dispatcher Specification

## 1. Request Signing (`src/crypto/signer.js`)
- `signPayload({ secret, timestamp, rawBody })` returns `"sha256=<lowercase-hex>"` computed as HMAC-SHA256 over `"${timestamp}.${rawBody}"`.
- `verifySignature({ secret, timestamp, rawBody, signature, nowMs, toleranceMs = 300_000 })` returns boolean:
  - Must reject missing/non-string inputs or timestamps outside `±toleranceMs` from `nowMs`.
  - Must compare digests using `crypto.timingSafeEqual` (after checking equal buffer lengths).

## 2. Per-Endpoint Rate Limiter (`src/limiter/rateLimiter.js`)
- `createRateLimiter({ maxRequests, windowMs, clock })`:
  - Tracks timestamps per `endpointKey` independently (sliding or fixed window).
  - `tryAcquire(endpointKey)` returns `{ allowed: true, retryAfterMs: 0 }` if under `maxRequests` in the current `windowMs`; otherwise returns `{ allowed: false, retryAfterMs }` where `retryAfterMs > 0` is the ms until a slot frees.

## 3. Idempotency Store (`src/store/idempotencyStore.js`)
- `createIdempotencyStore()`:
  - `hasDelivered(eventId)` -> boolean (ONLY true for events marked delivered).
  - `markDelivered(eventId, receipt)` -> stores receipt.
  - `getReceipt(eventId)` -> receipt or null.
  - Failed attempts MUST NOT mark an event as delivered so future retries/replays succeed.

## 4. Dead-Letter Queue (`src/store/deadLetterQueue.js`)
- `createDeadLetterQueue()`:
  - `enqueue(record)`, `list()`, `get(eventId)`, `remove(eventId)`, `size()`.

## 5. Dispatcher (`src/dispatcher.js`)
- `createWebhookDispatcher({ transport, clock, maxAttempts = 3, baseBackoffMs = 100, rateLimit = null, idempotencyStore, dlq })`:
  - `rateLimit` may be `null`, a `createRateLimiter(...)` instance (with `.tryAcquire(endpoint)`), OR a config object `{ maxRequests, windowMs }` (from which the dispatcher creates a limiter using its `clock`).
  - `dispatch({ eventId, endpoint, secret, payload })`:
    1. If `idempotencyStore.hasDelivered(eventId)`, return `{ ok: true, status: 'duplicate', attempts: 0, eventId }` WITHOUT calling `transport`.
    2. Serialize `rawBody = JSON.stringify(payload)` once.
    3. Attempt loop up to `maxAttempts`:
       - If `rateLimit` is configured, acquire slot for `endpoint`; if throttled (`!allowed`), `await clock.sleep(retryAfterMs)` and re-check (does NOT consume a delivery attempt!).
       - Sign with `timestamp = String(clock.now())` and header `X-Webhook-Signature`, `X-Webhook-Timestamp`, `X-Webhook-Event-Id`.
       - Call `transport({ endpoint, headers, body: rawBody })` returning `{ status, retryAfterMs? }` (or throwing network error).
       - On `2xx`: mark delivered in `idempotencyStore` and return `{ ok: true, status: 'delivered', attempts, httpStatus, eventId }`.
       - On `4xx` EXCEPT `429`: non-retryable! Immediately record in DLQ with `{ eventId, endpoint, secret, payload, attempts, reason, lastStatus }` and return `{ ok: false, status: 'dead_lettered', attempts, httpStatus, eventId }`.
       - On `429`, `5xx`, or thrown network error: if `attempts < maxAttempts`, sleep `retryAfterMs` (if positive number on 429) else exponential backoff `baseBackoffMs * (2 ** (attempts - 1))` via `clock.sleep(ms)` and retry; otherwise enqueue to DLQ and return `{ ok: false, status: 'dead_lettered', attempts, httpStatus: lastStatus, eventId }`.
  - `replayDeadLetters()`:
    - Iterates current DLQ items; for each, calls `dispatch(...)`; if delivered, removes from DLQ! Returns `{ replayed, succeeded, failed }`.
