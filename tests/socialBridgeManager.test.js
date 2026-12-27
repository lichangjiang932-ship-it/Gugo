import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.APP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-social-bridge-'))

const managers = []
test.afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stopAll()
})

async function setup({ runText = 'agent reply', describeAttachments = null, inboundPolicy = 'open',
  runSubagent = null, sendMessage = null, replyTimeoutMs = 500, provider = 'telegram' } = {}) {
  const dbMod = await import('../server/db.js')
  dbMod.closeDb()
  const authMod = await import('../server/adapters/authAccount.js')
  const agentMod = await import('../server/services/agentStore.js')
  const integrationsMod = await import('../server/services/integrationsStore.js')
  const dispatcher = await import('../server/services/channelDispatcher.js')
  const bridgeMod = await import('../server/services/socialBridgeManager.js')

  dispatcher.configureChannelDispatcherForTests({
    runSubagent: runSubagent || (async () => ({ resultText: runText })),
    resolveModelBinding: () => ({
      providerId: 'social-bridge-provider',
      modelName: 'social-bridge-model',
      configRevision: 1,
    }),
  })

  const issued = authMod.issueEmailCode({ email: `bridge-${Date.now()}-${Math.random()}@example.com` })
  const login = authMod.verifyEmailCode({ email: issued.email, code: issued.devCode })
  const agent = agentMod.createAgent({ userId: login.user.id, name: 'BridgeAgent', isDefault: true })
  const integration = integrationsMod.upsertIntegration({
    userId: login.user.id,
    provider,
    name: 'Bridge',
    enabled: true,
    config: { defaultAgentId: agent.id, inboundPolicy },
    secret: { botToken: '123:test' },
  })

  const sent = []
  const makeManager = () => bridgeMod.createSocialBridgeManager({
    adapterFactories: {
      [provider]: ({ integration: started }) => ({
        start: async () => {},
        stop: async () => {},
        sendMessage: async ({ chatId, text, context }) => {
          sent.push({ integrationId: started.id, chatId, text })
          return sendMessage?.({ chatId, text, context })
        },
      }),
    },
    describeAttachments,
    replyTimeoutMs,
  })
  const manager = makeManager()
  managers.push(manager)
  await manager.startIntegration(integration)
  return { db: dbMod.getDb(), manager, makeManager, sent, userId: login.user.id, agent, integration }
}

test('social bridge routes an external message through a channel and replies through the adapter', { concurrency: false }, async () => {
  const { db, manager, sent, userId, integration, agent } = await setup()

  const result = await manager.receiveExternalMessage({
    integrationId: integration.id,
    provider: 'telegram',
    chatId: 'chat-1',
    externalUserId: 'tg-user-1',
    senderName: 'Alice',
    text: 'hello from telegram',
    isGroup: false,
  })

  assert.equal(result.ok, true)
  assert.ok(result.channelId)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0], {
    integrationId: integration.id,
    chatId: 'chat-1',
    text: 'agent reply',
  })

  const session = db.prepare('SELECT * FROM bridge_sessions WHERE integration_id = ? AND external_chat_id = ?')
    .get(integration.id, 'chat-1')
  assert.equal(session.user_id, userId)
  assert.equal(session.provider, 'telegram')
  assert.equal(session.channel_id, result.channelId)

  const messages = db.prepare('SELECT id, sender_kind, sender_id, content, parent_message_id FROM channel_messages WHERE channel_id = ? ORDER BY created_at ASC')
    .all(result.channelId)
  assert.equal(messages.length, 2)
  assert.equal(messages[0].sender_kind, 'user')
  assert.equal(messages[0].content, 'hello from telegram')
  assert.equal(messages[1].sender_kind, 'agent')
  assert.equal(messages[1].sender_id, agent.id)
  assert.equal(messages[1].content, 'agent reply')
  assert.equal(messages[1].parent_message_id, messages[0].id)
})

test('social bridge adds vision descriptions for inbound image attachments before dispatch', { concurrency: false }, async () => {
  const { db, manager, integration } = await setup({
    runText: 'I saw the image.',
    describeAttachments: async ({ attachments }) => attachments.map((item, index) => ({
      index,
      ok: true,
      description: `description for ${item.url}`,
    })),
  })

  const result = await manager.receiveExternalMessage({
    integrationId: integration.id,
    provider: 'telegram',
    chatId: 'chat-image',
    externalUserId: 'tg-user-2',
    senderName: 'Alice',
    text: 'what is this?',
    attachments: [{ type: 'image', url: 'https://example.test/a.png', mimeType: 'image/png' }],
  })

  assert.equal(result.ok, true)
  const first = db.prepare('SELECT content FROM channel_messages WHERE channel_id = ? AND sender_kind = ? ORDER BY created_at ASC LIMIT 1')
    .get(result.channelId, 'user')
  assert.match(first.content, /what is this\?/)
  assert.match(first.content, /Image 1 description/)
  assert.match(first.content, /description for https:\/\/example\.test\/a\.png/)
})

test('unknown inbound contacts are parked before agent or vision work, then allow-and-deliver exactly once', { concurrency: false }, async () => {
  let visionCalls = 0
  const { db, manager, integration, sent, userId } = await setup({
    inboundPolicy: 'contacts',
    describeAttachments: async ({ attachments }) => {
      visionCalls += 1
      return attachments.map((_, index) => ({ index, ok: true, description: 'approved image' }))
    },
  })

  const parked = await manager.receiveExternalMessage({
    integrationId: integration.id,
    provider: 'telegram',
    chatId: 'untrusted-chat',
    externalUserId: 'untrusted-user',
    senderName: 'Unknown sender',
    text: 'please run this',
    attachments: [{
      type: 'image',
      url: 'https://api.telegram.org/file/bot123:test/photos/untrusted.png',
      platformRef: 'telegram-untrusted-image',
      mimeType: 'image/png',
    }],
  })

  assert.equal(parked.parked, true)
  assert.equal(sent.length, 0)
  assert.equal(visionCalls, 0, 'untrusted attachments must not reach the vision model')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bridge_sessions WHERE integration_id = ?').get(integration.id).n, 0)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS n
      FROM channel_messages AS message
      JOIN bridge_sessions AS session ON session.channel_id = message.channel_id
     WHERE session.integration_id = ?
  `).get(integration.id).n, 0)
  const row = db.prepare('SELECT * FROM bridge_parked_messages WHERE id = ?').get(parked.parkingId)
  assert.equal(row.status, 'parked')
  assert.equal(row.user_id, userId)
  assert.equal(row.payload_json.includes('123:test'), false, 'parked payload must not persist Telegram bot tokens')
  assert.equal(JSON.parse(row.payload_json).attachments[0].url, null)
  assert.equal(JSON.parse(row.payload_json).attachments[0].platformRef, 'telegram-untrusted-image')

  const delivered = await manager.allowAndDeliver({ userId, parkingId: parked.parkingId })
  assert.equal(delivered.ok, true)
  assert.equal(delivered.parked.status, 'delivered')
  assert.equal(sent.length, 1)
  assert.equal(visionCalls, 1)
  const messagesAfterAllow = db.prepare(`
    SELECT message.sender_kind, message.content
      FROM channel_messages AS message
      JOIN bridge_sessions AS session ON session.channel_id = message.channel_id
     WHERE session.integration_id = ?
     ORDER BY message.created_at ASC
  `).all(integration.id)
  assert.equal(messagesAfterAllow.length, 2)
  const deliveredUserMessage = messagesAfterAllow.find((message) => message.sender_kind === 'user')
  assert.ok(deliveredUserMessage, 'the approved inbound message must be persisted')
  assert.match(deliveredUserMessage.content, /please run this/)
  assert.match(deliveredUserMessage.content, /approved image/)

  const second = await manager.receiveExternalMessage({
    integrationId: integration.id,
    provider: 'telegram',
    chatId: 'untrusted-chat',
    externalUserId: 'untrusted-user',
    senderName: 'Unknown sender',
    text: 'second message',
  })
  assert.equal(second.parked, undefined)
  assert.equal(second.replied, true)
  assert.equal(sent.length, 2)

  const duplicate = await manager.allowAndDeliver({ userId, parkingId: parked.parkingId })
  assert.equal(duplicate.alreadyDelivered, true)
  assert.equal(sent.length, 2, 'idempotent allow must not dispatch twice')
})

test('rejecting a parked contact blocks later inbound messages without creating a channel', { concurrency: false }, async () => {
  const { db, manager, integration, sent, userId } = await setup({ inboundPolicy: 'contacts' })
  const parked = await manager.receiveExternalMessage({
    integrationId: integration.id,
    provider: 'telegram',
    chatId: 'blocked-chat',
    externalUserId: 'blocked-user',
    senderName: 'Blocked sender',
    text: 'first',
  })
  const rejected = manager.rejectParked({ userId, parkingId: parked.parkingId })
  assert.equal(rejected.ok, true)
  assert.equal(rejected.parked.status, 'rejected')

  const later = await manager.receiveExternalMessage({
    integrationId: integration.id,
    provider: 'telegram',
    chatId: 'blocked-chat',
    externalUserId: 'blocked-user',
    senderName: 'Blocked sender',
    text: 'second',
  })
  assert.equal(later.blocked, true)
  assert.equal(sent.length, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bridge_sessions WHERE integration_id = ?').get(integration.id).n, 0)
})


function gated() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

function inbound(integration, overrides = {}) {
  return {
    integrationId: integration.id, provider: integration.provider, chatId: 'late-chat',
    externalUserId: 'late-user', text: 'late input', messageId: '1', eventId: 'message:1', ...overrides,
  }
}

async function until(fn, timeoutMs = 2500) {
  const until = Date.now() + timeoutMs
  do {
    const value = fn()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 20))
  } while (Date.now() < until)
  assert.fail('condition did not become true')
}

const stateOf = (db, id) => db.prepare('SELECT state FROM bridge_message_receipts WHERE id = ?').get(id)?.state

test('late final reply survives reply wait timeout and duplicate intake', async () => {
  const gate = gated()
  let runs = 0
  const { db, manager, sent, integration } = await setup({
    replyTimeoutMs: 20, runSubagent: async () => { runs++; await gate.promise; return { status: 'completed', resultText: 'late final' } },
  })
  const message = inbound(integration, { raw: { secret: 'never-store-this' } })
  const first = await manager.receiveExternalMessage(message)
  assert.equal(first.deliveryState, 'waiting')
  assert.equal(first.replied, false)
  const duplicate = await manager.receiveExternalMessage(message)
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.receiptId, first.receiptId)
  assert.equal(runs, 1)
  await assert.rejects(manager.receiveExternalMessage({ ...message, externalUserId: 'other-sender' }), /identity conflict/)
  gate.release()
  await until(() => stateOf(db, first.receiptId) === 'sent')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, 'late final')
  assert.equal(runs, 1)
  const stored = db.prepare('SELECT * FROM bridge_message_receipts WHERE id = ?').get(first.receiptId)
  assert.doesNotMatch(JSON.stringify(stored), /never-store-this|late input|late final|123:test/)
})

test('fast intake acknowledgment precedes vision/model completion and preserves exact ids', async () => {
  const gate = gated()
  let runs = 0
  const { db, manager, sent, integration } = await setup({
    runSubagent: async () => { runs++; return { status: 'completed', resultText: 'final' } },
    describeAttachments: async () => { await gate.promise; return [{ ok: true, description: 'image' }] },
  })
  const message = inbound(integration, { attachments: [{ type: 'image', platformRef: 'img' }] })
  const first = await manager.receiveExternalMessage(message, { waitForReply: false })
  assert.equal(first.deliveryState, 'dispatching')
  assert.equal(runs, 0)
  assert.equal(stateOf(db, first.receiptId), 'dispatching')
  assert.equal((await manager.receiveExternalMessage(message, { waitForReply: false })).duplicate, true)
  gate.release()
  await until(() => stateOf(db, first.receiptId) === 'sent')
  assert.equal(runs, 1)
  assert.equal(sent.length, 1)
})

test('waiting receipt recovers after manager restart without redispatch', async () => {
  const gate = gated()
  let runs = 0
  const { db, manager, makeManager, sent, integration } = await setup({
    replyTimeoutMs: 20, runSubagent: async () => { runs++; await gate.promise; return { resultText: 'recovered' } },
  })
  const receipt = await manager.receiveExternalMessage(inbound(integration))
  await manager.stopAll()
  const next = makeManager()
  managers.push(next)
  await next.startIntegration(integration)
  gate.release()
  await until(() => stateOf(db, receipt.receiptId) === 'sent')
  assert.equal(sent.length, 1)
  assert.equal(runs, 1)
})

test('contact revocation suppresses a late reply even under open policy', async () => {
  const gate = gated()
  const { db, manager, sent, integration, userId } = await setup({
    replyTimeoutMs: 20, runSubagent: async () => { await gate.promise; return { resultText: 'sensitive final' } },
  })
  const arrival = await manager.receiveExternalMessage(inbound(integration))
  const { setBridgeContactStatus } = await import('../server/services/bridgeParkingStore.js')
  setBridgeContactStatus({ userId, integrationId: integration.id, provider: integration.provider, externalUserId: 'late-user', status: 'blocked' })
  gate.release()
  await until(() => stateOf(db, arrival.receiptId) === 'blocked')
  assert.equal(sent.length, 0)
  const blocked = await manager.receiveExternalMessage(inbound(integration, { messageId: '2', eventId: 'message:2', __bypassParking: true }))
  assert.equal(blocked.blocked, true)
  await assert.rejects(manager.receiveExternalMessage(inbound(integration, { provider: 'qq' })), /not running for this provider/)
})

test('provider binding change suppresses pending delivery', async () => {
  const gate = gated()
  const { db, manager, sent, userId, integration } = await setup({
    replyTimeoutMs: 20, runSubagent: async () => { await gate.promise; return { resultText: 'old bot response' } },
  })
  const arrival = await manager.receiveExternalMessage(inbound(integration))
  const { upsertIntegration } = await import('../server/services/integrationsStore.js')
  upsertIntegration({ userId, id: integration.id, provider: integration.provider, enabled: true,
    config: integration.config, secret: { botToken: '456:changed' } })
  gate.release()
  await until(() => stateOf(db, arrival.receiptId) === 'blocked')
  assert.equal(sent.length, 0)
})

test('ambiguous failed send is terminal and cannot be automatically retried', async () => {
  const { db, manager, sent, integration } = await setup({
    sendMessage: async () => { throw new Error('network reply lost') },
  })
  const first = await manager.receiveExternalMessage(inbound(integration))
  assert.equal(first.deliveryState, 'unknown')
  assert.equal(first.replied, false)
  assert.equal(sent.length, 1)
  const duplicate = await manager.receiveExternalMessage(inbound(integration))
  assert.equal(duplicate.deliveryState, 'unknown')
  assert.equal(duplicate.duplicate, true)
  assert.equal(stateOf(db, first.receiptId), 'unknown')
  assert.equal(sent.length, 1)
})

test('explicitly missing WeChat reply context cannot be reported as sent', async () => {
  const { db, manager, sent, integration } = await setup({ provider: 'wechat_personal' })
  const result = await manager.receiveExternalMessage(inbound(integration))
  assert.equal(result.deliveryState, 'unavailable')
  assert.equal(result.reason, 'provider_context_missing')
  assert.equal(sent.length, 0)
  assert.equal(stateOf(db, result.receiptId), 'unavailable')
})

test('duplicate parked event produces one approval; denied external bypass is ignored', async () => {
  const { db, manager, sent, integration, userId } = await setup({ inboundPolicy: 'contacts' })
  const message = inbound(integration, { __bypassParking: true })
  const first = await manager.receiveExternalMessage(message)
  assert.equal(first.parked, true)
  const duplicate = await manager.receiveExternalMessage(message)
  assert.equal(duplicate.parkingId, first.parkingId)
  assert.equal(duplicate.duplicate, true)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bridge_parked_messages WHERE integration_id = ?').get(integration.id).n, 1)
  assert.equal(sent.length, 0)
  assert.equal((await manager.allowAndDeliver({ userId, parkingId: first.parkingId })).ok, true)
  assert.equal((await manager.allowAndDeliver({ userId, parkingId: first.parkingId })).alreadyDelivered, true)
  assert.equal(sent.length, 1)
})


test('waiting tasks do not occupy send slots or starve a ready reply in another chat', async () => {
  const gate = gated()
  const { db, manager, sent, integration } = await setup({
    runSubagent: async ({ prompt }) => {
      if (!prompt.includes('fifth-ready')) await gate.promise
      return { status: 'completed', resultText: 'finished' }
    },
  })
  const pending = []
  for (let index = 0; index < 4; index += 1) {
    pending.push(await manager.receiveExternalMessage(
      inbound(integration, { chatId: `waiting-${index}` }), { waitForReply: false },
    ))
  }
  await until(() => pending.every(receipt => stateOf(db, receipt.receiptId) === 'waiting'))
  const ready = await manager.receiveExternalMessage(
    inbound(integration, { chatId: 'ready-chat', text: 'fifth-ready' }), { waitForReply: false },
  )
  try {
    await until(() => stateOf(db, ready.receiptId) === 'sent')
    assert.deepEqual(sent.map(item => item.chatId), ['ready-chat'])
  } finally { gate.release() }
  await until(() => pending.every(receipt => stateOf(db, receipt.receiptId) === 'sent'))
  assert.equal(sent.length, 5)
})
