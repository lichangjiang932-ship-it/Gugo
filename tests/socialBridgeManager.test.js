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
    messageId: 'first-telegram',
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

  const session = db.prepare('SELECT * FROM bridge_sessions WHERE integration_id = ? AND channel_id = ?')
    .get(integration.id, result.channelId)
  assert.match(session.external_chat_id, /^gugo-private-v1:[0-9a-f]{64}$/)
  assert.equal(db.prepare('SELECT chat_id FROM bridge_message_receipts WHERE id = ?').get(result.receiptId).chat_id, 'chat-1')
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
    isGroup: false,
    externalUserId: 'tg-user-2',
    senderName: 'Alice',
    text: 'what is this?',
    messageId: 'image-message',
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
    isGroup: false,
    externalUserId: 'untrusted-user',
    senderName: 'Unknown sender',
    text: 'please run this',
    messageId: 'unknown-first',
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
    isGroup: false,
    externalUserId: 'untrusted-user',
    senderName: 'Unknown sender',
    text: 'second message',
    messageId: 'unknown-second',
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
    isGroup: false,
    externalUserId: 'blocked-user',
    senderName: 'Blocked sender',
    text: 'first',
    messageId: 'blocked-first',
  })
  const rejected = manager.rejectParked({ userId, parkingId: parked.parkingId })
  assert.equal(rejected.ok, true)
  assert.equal(rejected.parked.status, 'rejected')

  const later = await manager.receiveExternalMessage({
    integrationId: integration.id,
    provider: 'telegram',
    chatId: 'blocked-chat',
    isGroup: false,
    externalUserId: 'blocked-user',
    senderName: 'Blocked sender',
    text: 'second',
    messageId: 'blocked-second',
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
    externalUserId: 'late-user', isGroup: false, text: 'late input', messageId: '1', eventId: 'message:1', ...overrides,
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


test('parked intake expires both payload and receipt; duplicate is a terminal tombstone and cannot grant contact', async () => {
  const { db, manager, integration, userId, sent } = await setup({ inboundPolicy: 'contacts' })
  const message = inbound(integration)
  const first = await manager.receiveExternalMessage(message)
  assert.equal(first.parked, true)
  const expired = Date.now() - 25 * 60 * 60 * 1000
  db.prepare('UPDATE bridge_message_receipts SET created_at = ? WHERE id = ?').run(expired, first.receiptId)
  db.prepare('UPDATE bridge_parked_messages SET created_at = ? WHERE id = ?').run(expired, first.parkingId)
  const duplicate = await manager.receiveExternalMessage(message)
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.receiptId, first.receiptId)
  assert.equal(duplicate.deliveryState, 'unavailable')
  assert.equal(duplicate.reason, 'parked_expired')
  assert.equal(db.prepare('SELECT status,error FROM bridge_parked_messages WHERE id = ?').get(first.parkingId).error, 'parked_expired')
  const lateApproval = await manager.allowAndDeliver({ userId, parkingId: first.parkingId })
  assert.equal(lateApproval.ok, false)
  assert.equal(lateApproval.parked.status, 'failed')
  const { getBridgeContact } = await import('../server/services/bridgeParkingStore.js')
  assert.equal(getBridgeContact({ userId, integrationId: integration.id, provider: integration.provider, externalUserId: message.externalUserId }).status, 'pending')
  assert.equal(sent.length, 0)
  const fresh = await manager.receiveExternalMessage(inbound(integration, { messageId: 'fresh', eventId: 'message:fresh' }))
  assert.equal(fresh.parked, true)
  assert.notEqual(fresh.receiptId, first.receiptId)
})

test('distinct unknown messages are limited per sender and per integration without occupying trusted capacity', async () => {
  const { db, manager, integration, userId, sent } = await setup({ inboundPolicy: 'contacts' })
  const { setBridgeContactStatus } = await import('../server/services/bridgeParkingStore.js')
  const message = (sender, i) => inbound(integration, {
    externalUserId: sender, chatId: sender, messageId: String(i), eventId: 'message:' + i,
  })
  const first = await manager.receiveExternalMessage(message('unknown-0', 0))
  for (let i = 1; i < 4; i++) assert.equal((await manager.receiveExternalMessage(message('unknown-0', i))).parked, true)
  const overflow = await manager.receiveExternalMessage(message('unknown-0', 4))
  assert.equal(overflow.dropped, true)
  assert.equal(overflow.reason, 'parked_quota_exceeded')
  assert.equal(Object.hasOwn(overflow, 'receiptId'), false)
  const duplicate = await manager.receiveExternalMessage(message('unknown-0', 0))
  assert.equal(duplicate.receiptId, first.receiptId)
  assert.equal(duplicate.duplicate, true)
  for (let sender = 1; sender < 8; sender++) {
    for (let i = 0; i < 4; i++) assert.equal((await manager.receiveExternalMessage(message('unknown-' + sender, i))).parked, true)
  }
  const scopeOverflow = await manager.receiveExternalMessage(message('unknown-overflow', 0))
  assert.equal(scopeOverflow.reason, 'parked_quota_exceeded')
  assert.equal(db.prepare("SELECT COUNT(*) n FROM bridge_message_receipts WHERE integration_id = ? AND state = 'parked'").get(integration.id).n, 32)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM bridge_parked_messages WHERE integration_id = ?').get(integration.id).n, 32)
  setBridgeContactStatus({ userId, integrationId: integration.id, provider: integration.provider, externalUserId: 'trusted', status: 'allowed' })
  assert.equal((await manager.receiveExternalMessage(message('trusted', 0))).replied, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatId, 'trusted')
})

test('oversize unknown payload is refused before durable claim, notifications, vision or agent work', async () => {
  let visionCalls = 0
  const { db, manager, integration, sent } = await setup({
    inboundPolicy: 'contacts', describeAttachments: async () => { visionCalls++; return [] },
  })
  const result = await manager.receiveExternalMessage(inbound(integration, { text: 'a'.repeat(66_000) }))
  assert.equal(result.reason, 'parked_payload_too_large')
  assert.equal(result.dropped, true)
  assert.equal(Object.hasOwn(result, 'receiptId'), false)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM bridge_message_receipts WHERE integration_id = ?').get(integration.id).n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM bridge_parked_messages WHERE integration_id = ?').get(integration.id).n, 0)
  assert.equal(visionCalls, 0)
  assert.equal(sent.length, 0)
})

test('blocking one parked contact rejects all of that sender\'s pending messages, keeps other senders, and drops new blocked inputs', async () => {
  const { db, manager, integration, userId, sent } = await setup({ inboundPolicy: 'contacts' })
  const firstMessage = inbound(integration, { messageId: '1', eventId: 'message:1' })
  const first = await manager.receiveExternalMessage(firstMessage)
  const second = await manager.receiveExternalMessage(inbound(integration, { messageId: '2', eventId: 'message:2' }))
  const other = await manager.receiveExternalMessage(inbound(integration, {
    externalUserId: 'another-user', chatId: 'another-chat', messageId: '1', eventId: 'message:1',
  }))
  assert.equal(manager.rejectParked({ userId, parkingId: first.parkingId }).ok, true)
  assert.equal(stateOf(db, first.receiptId), 'blocked')
  assert.equal(stateOf(db, second.receiptId), 'blocked')
  assert.equal(stateOf(db, other.receiptId), 'parked')
  assert.equal(db.prepare('SELECT status FROM bridge_parked_messages WHERE id = ?').get(second.parkingId).status, 'rejected')
  assert.equal((await manager.allowAndDeliver({ userId, parkingId: second.parkingId })).ok, false)
  const duplicate = await manager.receiveExternalMessage(firstMessage)
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.blocked, true)
  for (let i = 3; i < 20; i++) {
    const refused = await manager.receiveExternalMessage(inbound(integration, { messageId: String(i), eventId: 'message:' + i }))
    assert.equal(refused.blocked, true)
    assert.equal(refused.dropped, true)
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM bridge_message_receipts WHERE integration_id = ?').get(integration.id).n, 3)
  assert.equal(sent.length, 0)
})

test('retained untrusted tombstone quota does not stop trusted DM intake', async () => {
  const { db, manager, integration, userId, sent } = await setup({ inboundPolicy: 'contacts' })
  const { bridgeBinding } = await import('../server/services/bridgeMessageReceiptStore.js')
  const { setBridgeContactStatus } = await import('../server/services/bridgeParkingStore.js')
  const binding = bridgeBinding({ userId, integrationId: integration.id, provider: integration.provider })
  const timestamp = Date.now()
  const insert = db.prepare(`INSERT INTO bridge_message_receipts
    (id,user_id,integration_id,provider,chat_id,external_user_id,event_id,binding_hash,
     is_group,parking_id,state,reason,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,0,?,'unavailable','parked_expired',?,?)`)
  db.transaction(() => {
    for (let i = 0; i < 512; i++) insert.run(
      'seed-' + i, userId, integration.id, integration.provider, 'seed-chat', 'seed-user',
      'seed-event-' + i, binding, 'seed-parking-' + i, timestamp, timestamp,
    )
  })()
  assert.equal((await manager.receiveExternalMessage(inbound(integration))).reason, 'parked_quota_exceeded')
  setBridgeContactStatus({ userId, integrationId: integration.id, provider: integration.provider, externalUserId: 'late-user', status: 'allowed' })
  assert.equal((await manager.receiveExternalMessage(inbound(integration, { messageId: '2', eventId: 'message:2' }))).replied, true)
  assert.equal(sent.length, 1)
})

test('approval cannot consume trusted work capacity already at its limit', async () => {
  const { db, manager, integration, userId, sent } = await setup({ inboundPolicy: 'contacts' })
  const { bridgeBinding } = await import('../server/services/bridgeMessageReceiptStore.js')
  const { getBridgeContact } = await import('../server/services/bridgeParkingStore.js')
  const binding = bridgeBinding({ userId, integrationId: integration.id, provider: integration.provider })
  const first = await manager.receiveExternalMessage(inbound(integration))
  const timestamp = Date.now()
  const receiptInsert = db.prepare(`INSERT INTO bridge_message_receipts
    (id,user_id,integration_id,provider,chat_id,external_user_id,event_id,binding_hash,is_group,state,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,0,'dispatching',?,?)`)
  db.transaction(() => {
    for (let i = 0; i < 128; i++) receiptInsert.run(
      'trusted-seed-' + i, userId, integration.id, integration.provider, 'active-chat', 'active-user',
      'active-event-' + i, binding, timestamp, timestamp,
    )
  })()
  const refused = await manager.allowAndDeliver({ userId, parkingId: first.parkingId })
  assert.equal(refused.ok, false)
  assert.match(refused.error, /trusted bridge inbox is full/)
  assert.equal(stateOf(db, first.receiptId), 'parked')
  assert.equal(getBridgeContact({ userId, integrationId: integration.id, provider: integration.provider, externalUserId: 'late-user' }).status, 'pending')
  assert.equal(sent.length, 0)
})

test('groups and ambiguous peer identity cannot initiate or park work even with open policy or an approved contact', async () => {
  const { setBridgeContactStatus } = await import('../server/services/bridgeParkingStore.js')
  for (const inboundPolicy of ['open', 'contacts']) {
    let visionCalls = 0
    let runs = 0
    const { db, manager, integration, userId, sent } = await setup({
      inboundPolicy, runSubagent: async () => { runs++; return { resultText: 'should not run' } },
      describeAttachments: async () => { visionCalls++; return [] },
    })
    setBridgeContactStatus({ userId, integrationId: integration.id, provider: integration.provider, externalUserId: 'late-user', status: 'allowed' })
    for (const overrides of [{ isGroup: true }, { isGroup: undefined }, { externalUserId: undefined }]) {
      const result = await manager.receiveExternalMessage(inbound(integration, {
        ...overrides, attachments: [{ type: 'image', url: 'https://example.invalid/a' }],
      }))
      assert.equal(result.reason, 'private_scope_required')
      assert.equal(result.blocked, true)
      assert.equal(result.dropped, true)
    }
    const legacyReply = await manager.sendReply({
      integrationId: integration.id, provider: integration.provider, chatId: 'group-id', text: 'secret',
    })
    assert.equal(legacyReply.ok, false)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM bridge_message_receipts WHERE integration_id = ?').get(integration.id).n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM bridge_sessions WHERE integration_id = ?').get(integration.id).n, 0)
    assert.equal(runs, 0)
    assert.equal(visionCalls, 0)
    assert.equal(sent.length, 0)
    await manager.stopAll()
  }
})

test('legacy or group-scoped pending receipts cannot be delivered after verified-direct binding rollout', async () => {
  const gate = gated()
  const { db, manager, makeManager, integration, userId, sent } = await setup({
    inboundPolicy: 'contacts', replyTimeoutMs: 15,
    runSubagent: async () => { await gate.promise; return { status: 'completed', resultText: 'private result' } },
  })
  const { setBridgeContactStatus, getBridgeContact, parkBridgeMessage } = await import('../server/services/bridgeParkingStore.js')
  try {
    const pending = await manager.receiveExternalMessage(inbound(integration, {
      chatId: 'legacy-group', externalUserId: 'legacy-group-user', messageId: '1', eventId: 'message:1',
    }))
    db.prepare('UPDATE bridge_message_receipts SET is_group = 1, binding_hash = ? WHERE id = ?').run('old-binding', pending.receiptId)
    const orphan = parkBridgeMessage({
      userId, integrationId: integration.id, provider: integration.provider,
      chatId: 'unknown-legacy-parked', externalUserId: 'unknown-legacy-user', payload: { text: 'legacy' },
    })
    setBridgeContactStatus({ userId, integrationId: integration.id, provider: integration.provider, externalUserId: 'late-user', status: 'allowed' })
    const waiting = await manager.receiveExternalMessage(inbound(integration, { messageId: '2', eventId: 'message:2' }))
    assert.equal(waiting.deliveryState, 'waiting')
    db.prepare('UPDATE bridge_message_receipts SET binding_hash = ? WHERE id = ?').run('old-binding', waiting.receiptId)
    await manager.stopAll()
    const restarted = makeManager()
    managers.push(restarted)
    await restarted.startIntegration(integration)
    for (const item of [pending, waiting]) {
      assert.equal(stateOf(db, item.receiptId), 'blocked')
      assert.equal(db.prepare('SELECT reason FROM bridge_message_receipts WHERE id = ?').get(item.receiptId).reason, 'private_scope_or_binding_unverified')
    }
    assert.equal((await restarted.allowAndDeliver({ userId, parkingId: pending.parkingId })).ok, false)
    assert.equal((await restarted.allowAndDeliver({ userId, parkingId: orphan.id })).ok, false)
    assert.equal(getBridgeContact({ userId, integrationId: integration.id, provider: integration.provider, externalUserId: 'legacy-group-user' }).status, 'pending')
    assert.equal((await restarted.receiveExternalMessage(inbound(integration, { messageId: '2', eventId: 'message:2' }))).duplicate, true)
    gate.release()
    await until(() => db.prepare("SELECT COUNT(*) n FROM channel_messages WHERE sender_kind = 'agent' AND parent_message_id = ?").get(waiting.messageId).n === 1)
    assert.equal(sent.length, 0)
  } finally { gate.release() }
})


test('verified private peer and binding preserve one scoped mapping; config change selects a new channel without rewriting history', async () => {
  const prompts = []
  const { db, manager, sent, integration, userId } = await setup({
    runSubagent: async ({ prompt }) => { prompts.push(prompt); return { status: 'completed', resultText: 'ok' } },
  })
  const first = await manager.receiveExternalMessage(inbound(integration, { text: 'first scoped message' }))
  const second = await manager.receiveExternalMessage(inbound(integration, {
    text: 'second scoped message', messageId: '2', eventId: 'message:2',
  }))
  assert.equal(second.channelId, first.channelId)
  assert.match(prompts[1], /first scoped message/)
  assert.equal(sent[0].chatId, 'late-chat', 'provider receives original ID, never the internal route key')
  assert.equal(db.prepare('SELECT chat_id FROM bridge_message_receipts WHERE id = ?').get(first.receiptId).chat_id, 'late-chat')
  const previous = db.prepare('SELECT * FROM bridge_sessions WHERE channel_id = ?').get(first.channelId)
  assert.match(previous.external_chat_id, /^gugo-private-v1:[0-9a-f]{64}$/)
  const { upsertIntegration } = await import('../server/services/integrationsStore.js')
  const { createAgent } = await import('../server/services/agentStore.js')
  const nextAgent = createAgent({ userId, name: 'NewScopedAgent' })
  const next = upsertIntegration({
    userId, id: integration.id, provider: integration.provider, enabled: true,
    config: { ...integration.config, defaultAgentId: nextAgent.id }, secret: { botToken: '123:test' },
  })
  await manager.startIntegration(next)
  const nextResult = await manager.receiveExternalMessage(inbound(next, { messageId: '3', eventId: 'message:3' }))
  assert.equal(nextResult.replied, true)
  assert.notEqual(nextResult.channelId, first.channelId)
  assert.doesNotMatch(prompts[2], /first scoped message/)
  assert.match(prompts[2], /NewScopedAgent/)
  assert.deepEqual(db.prepare('SELECT * FROM bridge_sessions WHERE id = ?').get(previous.id), previous)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM channel_messages WHERE channel_id = ?').get(first.channelId).n, 4)
})

test('old group and formerly ambiguous DM mappings cannot enter new verified private history', async () => {
  const seen = []
  const { db, manager, integration, userId, agent, sent } = await setup({
    runSubagent: async ({ prompt }) => { seen.push(prompt); return { status: 'completed', resultText: 'safe' } },
  })
  const { createChannel, appendMessage } = await import('../server/services/channelStore.js')
  for (const kind of ['group', 'dm']) {
    const peer = 'legacy-' + kind
    const channel = createChannel({ userId, name: 'Old ' + kind, kind, agentIds: [agent.id], defaultAgentId: agent.id })
    appendMessage({ userId, channelId: channel.id, senderKind: 'user', senderId: userId, content: 'OLD-MIXED-PRIVATE-' + kind })
    const timestamp = Date.now()
    const legacyId = 'legacy-mapping-' + kind
    db.prepare(`INSERT INTO bridge_sessions
      (id,user_id,integration_id,provider,external_chat_id,chat_type,external_user_id,channel_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      legacyId, userId, integration.id, integration.provider, peer, kind, peer, channel.id, timestamp, timestamp,
    )
    const oldRow = db.prepare('SELECT * FROM bridge_sessions WHERE id = ?').get(legacyId)
    const reply = await manager.receiveExternalMessage(inbound(integration, {
      chatId: peer, externalUserId: peer, eventId: 'message:' + kind, messageId: kind,
    }))
    assert.equal(reply.replied, true)
    assert.notEqual(reply.channelId, channel.id)
    assert.doesNotMatch(seen.at(-1), /OLD-MIXED-PRIVATE/)
    assert.deepEqual(db.prepare('SELECT * FROM bridge_sessions WHERE id = ?').get(legacyId), oldRow)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM channel_messages WHERE channel_id = ?').get(channel.id).n, 1)
  }
  assert.deepEqual(sent.map(item => item.chatId), ['legacy-group', 'legacy-dm'])
})

test('mutated verified mapping and sender mismatch prevent dispatch and late result delivery', async () => {
  const gate = gated()
  let runs = 0
  const { db, manager, integration, sent } = await setup({
    replyTimeoutMs: 20,
    runSubagent: async () => { runs++; await gate.promise; return { status: 'completed', resultText: 'private result' } },
  })
  try {
    const first = await manager.receiveExternalMessage(inbound(integration))
    assert.equal(first.deliveryState, 'waiting')
    db.prepare("UPDATE bridge_sessions SET external_user_id = 'other-user' WHERE channel_id = ?").run(first.channelId)
    const second = await manager.receiveExternalMessage(inbound(integration, { messageId: '2', eventId: 'message:2' }))
    assert.equal(second.deliveryState, 'unavailable')
    assert.equal(second.reason, 'dispatch_unavailable')
    assert.equal(runs, 1)
    gate.release()
    await until(() => stateOf(db, first.receiptId) === 'unavailable')
    assert.equal(sent.length, 0)
  } finally { gate.release() }
})

test('legacy direct-send API cannot send arbitrary text from parked or already-sent receipts', async () => {
  const { manager, integration, userId, sent } = await setup({ inboundPolicy: 'contacts' })
  const first = await manager.receiveExternalMessage(inbound(integration))
  const direct = (receiptId) => manager.sendReply({
    integrationId: integration.id, provider: integration.provider, chatId: 'late-chat',
    text: 'extra private text', context: { receiptId, isGroup: false },
  })
  assert.equal((await direct(first.receiptId)).ok, false)
  assert.equal(sent.length, 0)
  assert.equal((await manager.allowAndDeliver({ userId, parkingId: first.parkingId })).ok, true)
  assert.equal(sent.length, 1)
  assert.equal((await direct(first.receiptId)).ok, false)
  assert.equal(sent.length, 1)
})


test('verified private input without a stable provider event or message identity never executes or creates a receipt', async () => {
  let runs = 0
  let visions = 0
  const { db, manager, integration, sent } = await setup({
    runSubagent: async () => { runs++; return { resultText: 'unexpected' } },
    describeAttachments: async () => { visions++; return [] },
  })
  for (const ids of [
    { eventId: undefined, messageId: undefined },
    { eventId: '', messageId: '' },
    { eventId: '\u0000', messageId: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const refused = await manager.receiveExternalMessage(inbound(integration, {
      ...ids, attachments: [{ type: 'image', url: 'https://example.invalid/a' }],
    }))
    assert.equal(refused.reason, 'provider_identity_required')
    assert.equal(refused.dropped, true)
    assert.equal(Object.hasOwn(refused, 'receiptId'), false)
  }
  assert.equal(runs, 0)
  assert.equal(visions, 0)
  assert.equal(sent.length, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM bridge_message_receipts WHERE integration_id = ?').get(integration.id).n, 0)
  const admitted = await manager.receiveExternalMessage(inbound(integration, { eventId: undefined, messageId: 'stable-message' }))
  assert.equal(admitted.replied, true, 'valid provider message ID remains a supported stable fallback')
  const replay = await manager.receiveExternalMessage(inbound(integration, { eventId: undefined, messageId: 'stable-message' }))
  assert.equal(replay.duplicate, true)
  assert.equal(replay.receiptId, admitted.receiptId)
  assert.equal(runs, 1)
})
