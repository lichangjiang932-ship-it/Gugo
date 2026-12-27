import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createFeishuBridgeAdapter } from '../server/adapters/social/feishuBridge.js'
import { normalizeFeishuSocketEvent } from '../server/adapters/social/feishuSocketTransport.js'

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }]
const jsonResponse = (body, init = {}) => new Response(JSON.stringify(body), {
  headers: { 'content-type': 'application/json' }, ...init,
})

const EVENT = {
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
  message: { message_id: 'om_msg', chat_id: 'oc_chat', chat_type: 'p2p',
    message_type: 'text', content: '{"text":"hi"}' },
}

function fakeSdk() {
  const clients = []
  class EventDispatcher {
    register(handlers) { this.handlers = handlers; return this }
  }
  class WSClient {
    constructor(options) { this.options = options; this.state = 'connecting'; clients.push(this) }
    async start({ eventDispatcher }) { this.dispatcher = eventDispatcher }
    ready() { this.state = 'connected'; this.options.onReady() }
    getConnectionStatus() { return { state: this.state } }
    close() { this.closed = true; this.state = 'idle' }
    event(event = EVENT) { return this.dispatcher.handlers['im.message.receive_v1'](event) }
  }
  return { clients, sdk: { Domain: { Feishu: 'feishu', Lark: 'lark' }, LoggerLevel: { error: 1 }, EventDispatcher, WSClient } }
}

async function awaitCondition(predicate) {
  const deadline = Date.now() + 1500
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Condition did not become true')
    await delay(3)
  }
}

function fixture(options = {}) {
  const { clients, sdk } = fakeSdk()
  const integration = { id: 'integration', config: { mode: 'websocket', appId: 'cli_1234567890abcdef' }, secret: { appSecret: 'secret-not-for-output' } }
  const adapter = createFeishuBridgeAdapter({
    integration,
    sdkLoader: async () => sdk,
    connectTimeoutMs: 800,
    lookup: PUBLIC_DNS,
    fetchImpl: async () => { throw new Error('Unexpected HTTP request in fixture') },
    ...options,
  })
  return { clients, adapter }
}

test('Feishu socket starts lazily, reports actual READY, routes stable trusted sender IDs, and suppresses stale callbacks', async (t) => {
  const received = []
  const { clients, adapter } = fixture({ onMessage: async (message) => { received.push(message); return { sensitive: 'not-to-platform' } } })
  t.after(() => adapter.stop())
  assert.equal(adapter.getStatus().status, 'stopped')
  assert.equal(clients.length, 0)
  let resolved = false
  const start = adapter.start().then(() => { resolved = true })
  await awaitCondition(() => clients[0]?.dispatcher)
  assert.equal(adapter.getStatus().status, 'connecting')
  assert.equal(resolved, false)
  const client = clients[0]
  client.ready()
  await start
  assert.equal(adapter.getStatus().status, 'connected')
  assert.equal(client.options.autoReconnect, false)
  assert.equal(client.options.domain, 'feishu')
  assert.equal(await client.event(), undefined)
  assert.deepEqual(received, [{
    integrationId: 'integration', provider: 'feishu', chatId: 'oc_chat',
    externalUserId: 'ou_user', senderName: 'ou_user', text: 'hi', isGroup: false,
    messageId: 'om_msg', eventId: 'message:om_msg', attachments: [],
  }])
  await client.event({ ...EVENT, sender: { ...EVENT.sender, sender_type: 'app' } })
  assert.equal(received.length, 1)
  await adapter.stop()
  client.ready()
  await client.event()
  assert.equal(received.length, 1)
  assert.equal(client.closed, true)
  assert.equal(adapter.getStatus().status, 'stopped')
})

test('Feishu socket rejects missing/unsafe IDs, malformed events and bot messages', () => {
  assert.equal(normalizeFeishuSocketEvent({ ...EVENT, sender: { sender_type: 'user' } }, 'x'), null)
  assert.equal(normalizeFeishuSocketEvent({ ...EVENT, message: { ...EVENT.message, message_id: '\u0000' } }, 'x'), null)
  assert.equal(normalizeFeishuSocketEvent({ ...EVENT, message: { ...EVENT.message, content: 'broken' } }, 'x'), null)
  const group = normalizeFeishuSocketEvent({ ...EVENT, message: { ...EVENT.message, chat_type: 'group' } }, 'x')
  assert.equal(group.isGroup, true)
  const image = normalizeFeishuSocketEvent({ ...EVENT, message: { ...EVENT.message, message_type: 'image',
    content: '{"image_key":"opaque-id","url":"https://untrusted.example"}' } }, 'x')
  assert.deepEqual(image.attachments, [{ type: 'image', platformRef: 'opaque-id', mimeType: 'image/jpeg' }])
})

test('Feishu SDK start resolving without a READY is not a successful connection; errors are redacted', async (t) => {
  const { clients, adapter } = fixture({ connectTimeoutMs: 30 })
  t.after(() => adapter.stop())
  await assert.rejects(adapter.start(), { code: 'FEISHU_WEBSOCKET_FAILED' })
  assert.equal(clients[0]?.closed, true)
  assert.deepEqual(adapter.getStatus(), { status: 'error', error: 'Feishu long connection failed' })
})

test('stopping during initial handshake rejects the old startup and cannot resurrect old status or events', async (t) => {
  const received = []
  const { clients, adapter } = fixture({ onMessage: (message) => received.push(message) })
  t.after(() => adapter.stop())
  const start1 = adapter.start()
  const stopped = assert.rejects(start1, { code: 'FEISHU_WEBSOCKET_STOPPED' })
  await awaitCondition(() => clients[0]?.dispatcher)
  await adapter.stop()
  await stopped
  const start2 = adapter.start()
  await awaitCondition(() => clients[1]?.dispatcher)
  clients[0].ready()
  await clients[0].event()
  assert.equal(adapter.getStatus().status, 'connecting')
  clients[1].ready()
  await start2
  assert.equal(adapter.getStatus().status, 'connected')
  assert.equal(received.length, 0)
})

test('Feishu re-connects under its own bounded lifecycle and only new READY restores connectivity', async (t) => {
  const statuses = []
  const { clients, adapter } = fixture({ healthPollMs: 5, retryDelaysMs: [1, 1], onStatus: (s) => statuses.push(s.status) })
  t.after(() => adapter.stop())
  const start = adapter.start()
  await awaitCondition(() => clients[0]?.dispatcher)
  clients[0].ready()
  await start
  clients[0].state = 'idle'
  await awaitCondition(() => clients[1]?.dispatcher)
  assert.equal(clients[0].closed, true)
  assert.equal(adapter.getStatus().status, 'reconnecting')
  clients[0].ready()
  assert.equal(adapter.getStatus().status, 'reconnecting')
  clients[1].ready()
  await awaitCondition(() => adapter.getStatus().status === 'connected')
  assert.ok(statuses.includes('reconnecting'))
  await adapter.stop()
  assert.equal(clients[1].closed, true)
})

test('failed reconnects exhaust a finite retry budget without background dialing after stop', async (t) => {
  const { clients, adapter } = fixture({ connectTimeoutMs: 150, healthPollMs: 5, retryDelaysMs: [1] })
  t.after(() => adapter.stop())
  const start = adapter.start()
  await awaitCondition(() => clients[0]?.dispatcher)
  clients[0].ready()
  await start
  clients[0].state = 'failed'
  await awaitCondition(() => clients[1]?.dispatcher)
  clients[1].options.onError(new Error('secret-not-for-output'))
  await awaitCondition(() => adapter.getStatus().status === 'error')
  assert.equal(clients.length, 2)
  assert.equal(clients[1].closed, true)
  assert.doesNotMatch(adapter.getStatus().error, /secret/)
})

test('official SDK callback gets sanitized rejection when durable intake fails', async (t) => {
  const { clients, adapter } = fixture({ onMessage: () => { throw new Error('DB password=private') } })
  t.after(() => adapter.stop())
  const start = adapter.start()
  await awaitCondition(() => clients[0]?.dispatcher)
  clients[0].ready()
  await start
  await assert.rejects(clients[0].event(), (error) => error.code === 'FEISHU_INTAKE_FAILED' && !error.message.includes('private'))
})

test('legacy Feishu webhook mode never loads SDK; explicit Lark uses only fixed regional origin', async (t) => {
  let loads = 0
  const legacy = createFeishuBridgeAdapter({
    integration: { config: { appId: 'cli_1234567890abcdef' }, secret: { appSecret: 'x' } },
    sdkLoader: async () => { loads += 1; throw new Error('must not load') },
  })
  await legacy.start()
  assert.equal(loads, 0)
  assert.equal(legacy.getStatus, undefined)

  const { clients, adapter } = fixture({ integration: {
    id: 'lark', config: { appId: 'cli_1234567890abcdef', mode: 'websocket', domain: 'lark' }, secret: { appSecret: 'x' },
  } })
  t.after(() => adapter.stop())
  const start = adapter.start()
  await awaitCondition(() => clients[0]?.dispatcher)
  assert.equal(clients[0].options.domain, 'lark')
  clients[0].ready()
  await start
})

test('pure-local mode denies real SDK loading and public discovery', async () => {
  const previous = process.env.GUGO_PURE_LOCAL_MODE
  let loads = 0
  process.env.GUGO_PURE_LOCAL_MODE = '1'
  try {
    const { adapter } = fixture({ sdkLoader: async () => { loads += 1; throw new Error('unexpected') } })
    await assert.rejects(adapter.start(), { code: 'OUTBOUND_PURE_LOCAL_DENIED' })
    assert.equal(loads, 0)
    await adapter.stop()
  } finally {
    if (previous === undefined) delete process.env.GUGO_PURE_LOCAL_MODE
    else process.env.GUGO_PURE_LOCAL_MODE = previous
  }
})

test('SDK discovery is guarded against arbitrary hosts, non-WSS provider target, redirects, and private DNS', async (t) => {
  const requests = []
  let body = { code: 0, data: { URL: 'wss://msg-frontier.feishu.cn/ws/v2?device_id=fake' } }
  let redirect = false
  let dns = PUBLIC_DNS
  const { clients, adapter } = fixture({
    lookup: (...args) => dns(...args),
    fetchImpl: async (url, init) => {
      requests.push({ url, redirect: init.redirect })
      return redirect
        ? jsonResponse({}, { status: 302, headers: { location: 'https://evil.example/steal' } })
        : jsonResponse(body)
    },
  })
  t.after(() => adapter.stop())
  const start = adapter.start()
  await awaitCondition(() => clients[0]?.dispatcher)
  clients[0].ready()
  await start
  const http = clients[0].options.httpInstance
  const discovery = { url: 'https://open.feishu.cn/callback/ws/endpoint', method: 'POST', data: { AppID: 'fake', AppSecret: 'test' } }
  await assert.rejects(http.request({ ...discovery, url: 'https://evil.example/callback/ws/endpoint' }))
  assert.equal(requests.length, 0)
  assert.equal((await http.request(discovery)).data.URL, body.data.URL)
  assert.equal(requests[0].redirect, 'manual')
  body = { code: 0, data: { URL: 'wss://evil.example/ws' } }
  await assert.rejects(http.request(discovery), { code: 'FEISHU_WEBSOCKET_FAILED' })
  body = { code: 0, data: { URL: 'ws://msg-frontier.feishu.cn/ws' } }
  await assert.rejects(http.request(discovery), { code: 'FEISHU_WEBSOCKET_FAILED' })
  redirect = true
  await assert.rejects(http.request(discovery), { code: 'OUTBOUND_REDIRECT_LIMIT' })
  assert.equal(requests.some(({ url }) => String(url).includes('evil.example')), false)
  redirect = false
  dns = async () => [{ address: '127.0.0.1', family: 4 }]
  await assert.rejects(http.request(discovery), { code: 'OUTBOUND_ADDRESS_DENIED' })
  const agentLookup = clients[0].options.agent.options.lookup
  await assert.rejects(new Promise((resolve, reject) => agentLookup('msg-frontier.feishu.cn', {}, (err, ip) => err ? reject(err) : resolve(ip))), { code: 'FEISHU_WEBSOCKET_FAILED' })
  await adapter.stop()
  await assert.rejects(http.request(discovery), { code: 'FEISHU_WEBSOCKET_STOPPED' })
})

test('installed pinned SDK exports expected public WebSocket classes (no connection)', async () => {
  const sdk = await import('@larksuiteoapi/node-sdk')
  assert.equal(typeof sdk.WSClient, 'function')
  assert.equal(typeof sdk.EventDispatcher, 'function')
  assert.notEqual(sdk.Domain.Feishu, undefined)
})
