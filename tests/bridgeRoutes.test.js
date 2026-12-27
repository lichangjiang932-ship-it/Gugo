import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createHmac, createPrivateKey, sign } from 'node:crypto'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yma-bridge-routes-'))
process.env.APP_DATA_DIR = tempDir
process.env.APP_DB_PATH = path.join(tempDir, 'app.db')

const ED25519_SEED_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

function qqPrivateKey(secret) {
  let seedText = secret
  while (Buffer.byteLength(seedText, 'utf8') < 32) seedText += seedText
  return createPrivateKey({
    key: Buffer.concat([ED25519_SEED_PREFIX, Buffer.from(seedText, 'utf8').subarray(0, 32)]),
    format: 'der',
    type: 'pkcs8',
  })
}

function makeReq({ method = 'GET', url, body = null, token = null, headers = {} }) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method
  req.url = url
  req.headers = { ...headers }
  if (token) req.headers.authorization = `Bearer ${token}`
  if (body) req.headers['content-type'] = 'application/json'
  req.on = req.on.bind(req)
  return req
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    chunks: [],
    writeHead(status, headers = {}) {
      this.statusCode = status
      this.headers = headers
    },
    write(chunk) {
      this.chunks.push(Buffer.from(String(chunk)))
    },
    end(chunk = '') {
      if (chunk) this.chunks.push(Buffer.from(String(chunk)))
      this.ended = true
    },
    json() {
      const text = Buffer.concat(this.chunks).toString('utf8')
      return text ? JSON.parse(text) : {}
    },
  }
}

async function call(route, opts) {
  const req = makeReq(opts)
  const res = makeRes()
  await route(req, res)
  return res
}

test.after(async () => {
  const { closeDb } = await import('../server/db.js')
  closeDb()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

test('bridge route returns Feishu URL verification challenge', async () => {
  const routeMod = await import('../server/routes/bridgeRoutes.js')
  const route = routeMod.createBridgeRequestHandler({
    manager: { receiveExternalMessage: async () => ({ ok: true }) },
    getIntegration: () => ({
      id: 'int-1',
      provider: 'feishu',
      enabled: true,
      secret: { verificationToken: 'verify-feishu' },
    }),
  })

  const res = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/feishu/int-1',
    body: { type: 'url_verification', challenge: 'challenge-token', token: 'verify-feishu' },
  })

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { challenge: 'challenge-token' })
})

test('bridge route normalizes Telegram webhook messages', async () => {
  const calls = []
  const routeMod = await import('../server/routes/bridgeRoutes.js')
  const route = routeMod.createBridgeRequestHandler({
    getIntegration: () => ({
      id: 'int-telegram',
      provider: 'telegram',
      enabled: true,
      secret: { webhookSecret: 'telegram-webhook-secret' },
    }),
    manager: {
      receiveExternalMessage: async (message) => {
        calls.push(message)
        return { ok: true, channelId: 'channel-1' }
      },
    },
  })

  const res = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/telegram/int-telegram',
    headers: { 'x-telegram-bot-api-secret-token': 'telegram-webhook-secret' },
    body: {
      message: {
        message_id: 10,
        chat: { id: 42, type: 'private' },
        from: { id: 42, is_bot: false, first_name: 'Alice' },
        text: 'hello',
      },
    },
  })

  assert.equal(res.statusCode, 200)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    integrationId: 'int-telegram',
    provider: 'telegram',
    messageId: '10',
    eventId: 'message:10',
    chatId: '42',
    externalUserId: '42',
    senderName: 'Alice',
    text: 'hello',
    isGroup: false,
    attachments: [],
    raw: calls[0].raw,
  })
})

test('bridge route rejects unsigned webhooks before dispatch', async () => {
  let deliveries = 0
  let starts = 0
  const routeMod = await import('../server/routes/bridgeRoutes.js')
  const route = routeMod.createBridgeRequestHandler({
    getIntegration: () => ({
      id: 'int-telegram',
      provider: 'telegram',
      enabled: true,
      secret: { webhookSecret: 'telegram-webhook-secret' },
    }),
    manager: {
      startIntegration: async () => { starts += 1 },
      receiveExternalMessage: async () => { deliveries += 1 },
    },
  })

  const res = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/telegram/int-telegram',
    body: { message: { chat: { id: 123 }, from: { id: 42 }, text: 'forged' } },
  })

  assert.equal(res.statusCode, 401)
  assert.equal(deliveries, 0)
  assert.equal(starts, 0)
})

test('bridge route does not echo an unauthenticated Feishu challenge', async () => {
  const routeMod = await import('../server/routes/bridgeRoutes.js')
  const route = routeMod.createBridgeRequestHandler({
    getIntegration: () => ({
      id: 'int-1',
      provider: 'feishu',
      enabled: true,
      secret: { verificationToken: 'verify-feishu' },
    }),
  })

  const res = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/feishu/int-1',
    body: { type: 'url_verification', challenge: 'do-not-echo', token: 'wrong' },
  })

  assert.equal(res.statusCode, 401)
  assert.notEqual(res.json().challenge, 'do-not-echo')
})

test('bridge route verifies QQ Ed25519 signatures before dispatch', async () => {
  const secret = 'qq-app-secret'
  const timestamp = String(Math.floor(Date.now() / 1000))
  const body = {
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'message-1',
      author: { user_openid: 'user-1' },
      content: 'signed hello',
    },
  }
  const raw = JSON.stringify(body)
  const signature = sign(
    null,
    Buffer.from(`${timestamp}${raw}`, 'utf8'),
    qqPrivateKey(secret),
  ).toString('hex')
  const calls = []
  const routeMod = await import('../server/routes/bridgeRoutes.js')
  const route = routeMod.createBridgeRequestHandler({
    getIntegration: () => ({
      id: 'int-qq',
      provider: 'qq',
      enabled: true,
      secret: { appSecret: secret },
    }),
    manager: {
      receiveExternalMessage: async (message) => {
        calls.push(message)
        return { ok: true }
      },
    },
  })

  const res = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/qq/int-qq',
    headers: {
      'x-signature-timestamp': timestamp,
      'x-signature-ed25519': signature,
    },
    body,
  })

  assert.equal(res.statusCode, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, 'signed hello')
  assert.equal(calls[0].chatId, 'user-1')
  assert.equal(calls[0].externalUserId, 'user-1')
  assert.equal(calls[0].isGroup, false)
})

test('custom HMAC webhooks require a fresh signed timestamp and reject replay', async () => {
  const secret = 'generic-webhook-signing-secret'
  const timestamp = String(Math.floor(Date.now() / 1000))
  const body = {
    chatId: 'chat-1',
    userId: 'external-user-1',
    text: 'signed payload',
    isGroup: false, // Custom callback cannot self-attest private scope.
  }
  const raw = JSON.stringify(body)
  const signature = createHmac('sha256', secret)
    .update(`${timestamp}.${raw}`)
    .digest('hex')
  let deliveries = 0
  const routeMod = await import('../server/routes/bridgeRoutes.js')
  const route = routeMod.createBridgeRequestHandler({
    getIntegration: () => ({
      id: 'int-webhook',
      provider: 'webhook',
      enabled: true,
      secret: { signingSecret: secret },
    }),
    manager: {
      receiveExternalMessage: async () => {
        deliveries += 1
        return { ok: true }
      },
    },
  })

  const unsignedTimestamp = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/webhook/int-webhook',
    headers: { 'x-gugo-signature': signature },
    body,
  })
  assert.equal(unsignedTimestamp.statusCode, 401)

  const headers = {
    'x-gugo-timestamp': timestamp,
    'x-gugo-signature': `sha256=${signature}`,
  }
  const accepted = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/webhook/int-webhook',
    headers,
    body,
  })
  assert.equal(accepted.statusCode, 200)
  assert.deepEqual(accepted.json(), { ok: true })
  assert.equal(deliveries, 0, 'authenticated custom callback without trusted direct scope is ignored')

  const replayed = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/webhook/int-webhook',
    headers,
    body,
  })
  assert.equal(replayed.statusCode, 409)
  assert.equal(replayed.json().code, 'WEBHOOK_REPLAYED')
  assert.equal(deliveries, 0)

  const expiredTimestamp = String(Math.floor((Date.now() - 6 * 60 * 1000) / 1000))
  const expiredSignature = createHmac('sha256', secret)
    .update(`${expiredTimestamp}.${raw}`)
    .digest('hex')
  const expired = await call(route, {
    method: 'POST',
    url: '/api/bridge/webhook/webhook/int-webhook',
    headers: {
      'x-gugo-timestamp': expiredTimestamp,
      'x-gugo-signature': expiredSignature,
    },
    body,
  })
  assert.equal(expired.statusCode, 401)
  assert.equal(expired.json().code, 'WEBHOOK_TIMESTAMP_EXPIRED')
})

test('bridge route preserves the WeChat iLink unavailable error code', async () => {
  const routeMod = await import('../server/routes/bridgeRoutes.js')
  const route = routeMod.createBridgeRequestHandler({
    authenticate: () => 'user-1',
    getWechatQrcode: async () => {
      throw Object.assign(new Error('WeChat iLink service is unavailable'), {
        code: 'WECHAT_ILINK_UNAVAILABLE',
        statusCode: 503,
      })
    },
  })

  const res = await call(route, {
    method: 'GET',
    url: '/api/bridge/wechat/qrcode',
  })

  assert.equal(res.statusCode, 503)
  assert.deepEqual(res.json(), {
    ok: false,
    error: 'WeChat iLink service is unavailable',
    code: 'WECHAT_ILINK_UNAVAILABLE',
  })
})


test('default webhook lookup verifies an actual enabled integration without exposing internal IDs', async () => {
  const { issueEmailCode, verifyEmailCode } = await import('../server/adapters/authAccount.js')
  const { upsertIntegration } = await import('../server/services/integrationsStore.js')
  const { createBridgeRequestHandler } = await import('../server/routes/bridgeRoutes.js')
  const issued = issueEmailCode({ email: 'bridge-signed-lookup@example.test' })
  const { user } = verifyEmailCode({ email: issued.email, code: issued.devCode })
  const integration = upsertIntegration({
    userId: user.id, provider: 'telegram', enabled: true, name: 'Signed test',
    secret: { webhookSecret: 'real-scoped-webhook-secret' },
  })
  const calls = []
  const route = createBridgeRequestHandler({
    manager: { receiveExternalMessage: async (message, options) => {
      calls.push({ message, options })
      return { channelId: 'secret-channel', receiptId: 'internal-receipt' }
    } },
  })
  const body = { update_id: 777, message: { message_id: 11, chat: { id: 33, type: 'private' }, from: { id: 33, is_bot: false }, text: 'hello' } }
  const response = await call(route, {
    method: 'POST', url: `/api/bridge/webhook/telegram/${integration.id}`,
    headers: { 'x-telegram-bot-api-secret-token': 'real-scoped-webhook-secret' }, body,
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { ok: true })
  assert.equal(calls[0].message.eventId, 'update:777')
  assert.deepEqual(calls[0].options, { waitForReply: false })
  const badProvider = await call(route, {
    method: 'POST', url: `/api/bridge/webhook/feishu/${integration.id}`,
    headers: { 'x-telegram-bot-api-secret-token': 'real-scoped-webhook-secret' }, body,
  })
  assert.equal(badProvider.statusCode, 401)
  assert.equal(calls.length, 1)
})

test('Feishu WebSocket configuration rejects HTTP webhook intake after authentication', async () => {
  let delivered = 0
  const { createBridgeRequestHandler } = await import('../server/routes/bridgeRoutes.js')
  const route = createBridgeRequestHandler({
    getIntegration: () => ({
      id: 'feishu-ws', provider: 'feishu', enabled: true, config: { mode: 'websocket' },
      secret: { verificationToken: 'verify-feishu-ws' },
    }),
    manager: { receiveExternalMessage: async () => { delivered++ } },
  })
  const response = await call(route, {
    method: 'POST', url: '/api/bridge/webhook/feishu/feishu-ws',
    body: { type: 'url_verification', challenge: 'challenge-token', token: 'verify-feishu-ws' },
  })
  assert.equal(response.statusCode, 409)
  assert.equal(delivered, 0)
})

test('provider event identity does not guess numeric uint64 ids or hash message text', async () => {
  const { messageEventIdentity, telegramEventIdentity } = await import('../server/adapters/social/bridgeEventIdentity.js')
  const { _telegramInternals } = await import('../server/adapters/social/telegramBridge.js')
  const message = { message_id: 3, chat: { id: 1 }, from: { id: 2 }, text: 'same' }
  assert.deepEqual(telegramEventIdentity({ update_id: 42 }, message), { messageId: '3', eventId: 'update:42' })
  assert.equal(_telegramInternals.normalizeUpdate({ update_id: 42, message }).eventId, 'update:42')
  assert.equal(_telegramInternals.normalizeUpdate({ update_id: 43, edited_message: message }).eventId, 'update:43')
  assert.deepEqual(messageEventIdentity('18446744073709551615'), {
    messageId: '18446744073709551615', eventId: 'message:18446744073709551615',
  })
  assert.deepEqual(messageEventIdentity(Number('18446744073709551615')), { messageId: null, eventId: null })
})


test('signed Telegram group, channel and ambiguous private callbacks acknowledge without adapter startup or agent intake', async () => {
  const { createBridgeRequestHandler } = await import('../server/routes/bridgeRoutes.js')
  let starts = 0
  const messages = []
  const route = createBridgeRequestHandler({
    getIntegration: () => ({ id: 'direct-tg', provider: 'telegram', enabled: true, secret: { webhookSecret: 'tg-direct-token' } }),
    manager: { startIntegration: async () => { starts++ }, receiveExternalMessage: async message => { messages.push(message) } },
  })
  const sender = { id: 42, is_bot: false }
  const direct = { message_id: 1, chat: { id: 42, type: 'private' }, from: sender, text: 'test' }
  const denied = [
    { message: { ...direct, chat: { id: -11, type: 'group' } } },
    { channel_post: { ...direct, chat: { id: -1001, type: 'channel' } } },
    { message: { ...direct, chat: { id: 42 } } },
    { message: { ...direct, chat: { id: 77, type: 'private' } } },
    { message: { ...direct, from: { id: 42 } } },
    { message: { ...direct, from: { id: 42, is_bot: true } } },
    { message: { ...direct, sender_chat: { id: -1001 } } },
  ]
  const send = body => call(route, {
    method: 'POST', url: '/api/bridge/webhook/telegram/direct-tg',
    headers: { 'x-telegram-bot-api-secret-token': 'tg-direct-token' }, body,
  })
  for (const body of denied) {
    const res = await send(body)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { ok: true })
  }
  assert.equal(starts, 0)
  assert.equal(messages.length, 0)
  const verified = await send({ message: direct })
  assert.deepEqual(verified.json(), { ok: true })
  assert.equal(starts, 1)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].isGroup, false)
  const edited = await send({ update_id: 2, edited_message: { ...direct, text: 'edited command' } })
  assert.deepEqual(edited.json(), { ok: true })
  assert.equal(starts, 1, 'edited private message must not start another adapter or task')
  assert.equal(messages.length, 1)
})

test('Feishu HTTP requires the authenticated user-authored p2p message event envelope', async () => {
  const { createBridgeRequestHandler } = await import('../server/routes/bridgeRoutes.js')
  const calls = []
  let starts = 0
  const route = createBridgeRequestHandler({
    getIntegration: () => ({ id: 'direct-feishu', provider: 'feishu', enabled: true, secret: { verificationToken: 'direct-feishu-token' } }),
    manager: { startIntegration: async () => { starts++ }, receiveExternalMessage: async message => { calls.push(message) } },
  })
  const header = { event_type: 'im.message.receive_v1', token: 'direct-feishu-token' }
  const sender = { sender_type: 'user', sender_id: { open_id: 'ou_alice' } }
  const message = { message_id: 'om_test', chat_id: 'oc_private', chat_type: 'p2p', message_type: 'text', content: '{"text":"test"}' }
  const send = body => call(route, { method: 'POST', url: '/api/bridge/webhook/feishu/direct-feishu', body })
  for (const body of [
    { header, event: { sender, message: { ...message, chat_type: 'group' } } },
    { header, event: { sender, message: { ...message, chat_type: 'unknown' } } },
    { header, event: { sender: { ...sender, sender_type: 'app' }, message } },
    { header, event: { sender: { sender_type: 'user' }, message } },
    { token: 'direct-feishu-token', event: { sender, message } },
  ]) {
    const res = await send(body)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { ok: true })
  }
  assert.equal(starts, 0)
  assert.equal(calls.length, 0)
  const res = await send({ header, event: { sender, message } })
  assert.deepEqual(res.json(), { ok: true })
  assert.equal(starts, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].isGroup, false)
  assert.equal(calls[0].chatId, 'oc_private')
  assert.equal(calls[0].externalUserId, 'ou_alice')
})

test('QQ signed group, channel, missing event and conflicting C2C identities never start an adapter', async () => {
  const { createBridgeRequestHandler } = await import('../server/routes/bridgeRoutes.js')
  const secret = 'app-secret-direct-only-test'
  let starts = 0
  let delivered = 0
  const route = createBridgeRequestHandler({
    getIntegration: () => ({ id: 'direct-qq', provider: 'qq', enabled: true, secret: { appSecret: secret } }),
    manager: { startIntegration: async () => { starts++ }, receiveExternalMessage: async () => { delivered++ } },
  })
  const data = { id: 'msg1', content: 'fixture', author: { user_openid: 'c2c_user' } }
  for (const body of [
    { t: 'GROUP_AT_MESSAGE_CREATE', d: { ...data, author: { member_openid: 'member' }, group_openid: 'grp' } },
    { t: 'DIRECT_MESSAGE_CREATE', d: { ...data, channel_id: 'channel', guild_id: 'guild' } },
    { d: data },
    { t: 'C2C_MESSAGE_CREATE', d: { ...data, group_openid: 'grp' } },
    { t: 'C2C_MESSAGE_CREATE', d: { ...data, author: { ...data.author, member_openid: 'member' } } },
    { t: 'C2C_MESSAGE_CREATE', d: { ...data, user_openid: 'conflicting' } },
    { t: 'C2C_MESSAGE_CREATE', d: { ...data, author: { id: 'guild-user' } } },
  ]) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = sign(null, Buffer.from(timestamp + JSON.stringify(body)), qqPrivateKey(secret)).toString('hex')
    const res = await call(route, {
      method: 'POST', url: '/api/bridge/webhook/qq/direct-qq', body,
      headers: { 'x-signature-timestamp': timestamp, 'x-signature-ed25519': signature },
    })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { ok: true })
  }
  assert.equal(starts, 0)
  assert.equal(delivered, 0)
})
