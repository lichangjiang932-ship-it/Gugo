import crypto from 'node:crypto'
import { adapterStartedStatus, getPublicBridgeStatus } from './socialBridgeStatus.js'
import { getDb } from '../db.js'
import { getIntegrationCredentialsById } from './integrationsStore.js'
import { createChannel, getChannel } from './channelStore.js'
import { dispatchUserMessage } from './channelDispatcher.js'
import { ensureDefaultAgent, getAgent } from './agentStore.js'
import { describeImageAttachments } from '../adapters/visionAssist.js'
import { createTelegramBridgeAdapter } from '../adapters/social/telegramBridge.js'
import { createFeishuBridgeAdapter } from '../adapters/social/feishuBridge.js'
import { createQQBridgeAdapter } from '../adapters/social/qqBridge.js'
import { createWechatIlinkBridgeAdapter } from '../adapters/social/wechatIlinkBridge.js'
import { createNotification } from './notificationsStore.js'
import { stableProviderId } from '../adapters/social/bridgeEventIdentity.js'
import {
  bridgeBinding, claimBridgeReceipt, getBridgeReceipt, getParkingReceipt, publicBridgeReceipt,
  transitionBridgeReceipt, recoverInterruptedBridgeReceipts, expireBridgeParking,
  retireUnverifiedBridgeRoutes, hasTrustedBridgeCapacity, privateBridgeRouteKey,
} from './bridgeMessageReceiptStore.js'
import { createBridgeDeferredDelivery, isBridgeReceiptAuthorized } from './bridgeDeferredDelivery.js'
import {
  getBridgeContact,
  getParkedBridgeMessage,
  parkBridgeMessage,
  setBridgeContactStatus,
  transitionParkedBridgeMessage,
} from './bridgeParkingStore.js'

function newId() {
  return crypto.randomUUID?.() || `bridge-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function now() {
  return Date.now()
}

function cleanString(value) {
  return String(value ?? '').trim()
}

function platformLabel(provider) {
  return ({
    telegram: 'Telegram',
    feishu: 'Feishu',
    qq: 'QQ',
    wechat_personal: 'WeChat',
    wechat: 'WeChat',
  })[provider] || provider || 'Bridge'
}

function isImageAttachment(item) {
  const type = String(item?.type || '').toLowerCase()
  const mime = String(item?.mimeType || item?.mime || '').toLowerCase()
  return type === 'image' || mime.startsWith('image/')
}

function sanitizedInboundPayload(message, provider = '') {
  const omitCredentialUrl = cleanString(provider).toLowerCase() === 'telegram'
  return {
    text: cleanString(message.text),
    isGroup: !!message.isGroup,
    messageId: stableProviderId(message.messageId),
    eventId: stableProviderId(message.eventId),
    attachments: (Array.isArray(message.attachments) ? message.attachments : [])
      .slice(0, 20)
      .map((item) => ({
        type: cleanString(item?.type),
        url: omitCredentialUrl ? null : (cleanString(item?.url) || null),
        platformRef: cleanString(item?.platformRef) || null,
        filename: cleanString(item?.filename) || null,
        mimeType: cleanString(item?.mimeType || item?.mime) || null,
        size: Number.isFinite(Number(item?.size)) ? Number(item.size) : null,
        width: Number.isFinite(Number(item?.width)) ? Number(item.width) : null,
        height: Number.isFinite(Number(item?.height)) ? Number(item.height) : null,
      })),
  }
}

async function noopDescribeAttachments() {
  return []
}

function rowToBridgeSession(row) {
  if (!row) return null
  return {
    id: row.id,
    userId: row.user_id,
    integrationId: row.integration_id,
    provider: row.provider,
    externalChatId: row.external_chat_id,
    chatType: row.chat_type,
    externalUserId: row.external_user_id || null,
    externalUsername: row.external_username || null,
    channelId: row.channel_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function integrationUserId(integration) {
  return integration?.userId || integration?.user_id || null
}

function integrationConfig(integration) {
  return integration?.config || integration?.config_json || {}
}

function adapterKey(provider, integrationId) {
  return `${provider}:${integrationId}`
}

function getSessionByExternal({ userId, integrationId, provider, chatId }) {
  const row = getDb().prepare(`
    SELECT * FROM bridge_sessions
    WHERE user_id = ? AND integration_id = ? AND provider = ? AND external_chat_id = ?
  `).get(userId, integrationId, provider, chatId)
  return rowToBridgeSession(row)
}

function insertBridgeSession({
  userId,
  integrationId,
  provider,
  chatId,
  chatType,
  externalUserId,
  senderName,
  channelId,
}) {
  const ts = now()
  const id = newId()
  getDb().prepare(`
    INSERT INTO bridge_sessions
      (id, user_id, integration_id, provider, external_chat_id, chat_type, external_user_id, external_username, channel_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    userId,
    integrationId,
    provider,
    chatId,
    chatType,
    externalUserId || null,
    senderName || null,
    channelId,
    ts,
    ts,
  )
  return getSessionByExternal({ userId, integrationId, provider, chatId })
}

function updateBridgeSessionTouch({ sessionId, userId, senderName }) {
  getDb().prepare(`
    UPDATE bridge_sessions
    SET external_username = COALESCE(?, external_username), updated_at = ?
    WHERE id = ? AND user_id = ?
  `).run(senderName || null, now(), sessionId, userId)
}

function resolveBridgeAgent(runtime, { userId, config }) {
  const wanted = cleanString(config?.defaultAgentId || config?.agentId)
  if (wanted) {
    const agent = getAgent({ userId, id: wanted })
    if (agent) return agent
  }
  return ensureDefaultAgent({ userId })
}

function ensureBridgeSession(runtime, { integration, provider, chatId, externalUserId, senderName, bindingHash }) {
  const userId = integrationUserId(integration)
  if (!userId || !bindingHash || !externalUserId) throw new Error('verified bridge session scope required')
  const integrationId = integration.id
  // Keep historical raw peer mappings and channel transcripts intact, but
  // never reuse them as verified-DM context. Binding and sender changes also
  // establish a new isolated route without rewriting old receipt histories.
  const privateChatKey = privateBridgeRouteKey({ chatId, externalUserId, bindingHash })
  const scoped = { userId, integrationId, provider, chatId: privateChatKey }
  return getDb().transaction(() => {
    const existing = getSessionByExternal(scoped)
    if (existing) {
      const channel = getChannel({ userId, channelId: existing.channelId })
      if (existing.chatType !== 'dm' || existing.externalUserId !== externalUserId || channel?.kind !== 'dm') {
        throw new Error('verified private bridge session mismatch')
      }
      updateBridgeSessionTouch({ sessionId: existing.id, userId, senderName })
      return existing
    }
    const agent = resolveBridgeAgent(runtime, { userId, config: integrationConfig(integration) })
    const channel = createChannel({
      userId,
      name: [platformLabel(provider), 'dm', senderName || chatId].filter(Boolean).join(' / '),
      kind: 'dm',
      agentIds: [agent.id],
      defaultAgentId: agent.id,
    })
    return insertBridgeSession({
      ...scoped, chatType: 'dm', externalUserId, senderName, channelId: channel.id,
    })
  }).immediate()
}
async function buildInboundText(runtime, {
  userId,
  integrationId,
  provider,
  text,
  attachments = [],
}) {
  const base = cleanString(text)
  const images = attachments.filter(isImageAttachment)
  if (!images.length) return base
  const entry = runtime.adapters.get(adapterKey(provider, integrationId))
  const resolveAttachment = typeof entry?.adapter?.resolveAttachment === 'function'
    ? (attachment) => entry.adapter.resolveAttachment(attachment)
    : null
  let descriptions
  try {
    descriptions = await runtime.describeAttachments({
      userId,
      attachments: images,
      ...(resolveAttachment ? { resolveAttachment } : {}),
    })
  } catch (error) {
    descriptions = images.map((_, index) => ({
      index, ok: false, error: error?.message || String(error),
    }))
  }
  const blocks = descriptions.map((item, offset) => {
    const index = Number.isInteger(item?.index) ? item.index + 1 : offset + 1
    const body = item?.ok === false
      ? `failed: ${item.error || item.message || 'unknown error'}`
      : cleanString(item?.description || item?.text)
    return `[Image ${index} description]\n${body || '(empty)'}`
  })
  return [base, ...blocks].filter(Boolean).join('\n\n')
}

async function stopBridgeIntegration(runtime, integrationId, provider = null) {
  const previous = runtime.integrations.get(integrationId)
  if (provider && previous && previous.provider !== provider) return
  runtime.bindings.delete(integrationId)
  runtime.delivery.forgetIntegration(integrationId)
  const keys = []
  for (const key of runtime.adapters.keys()) {
    if (key.endsWith(`:${integrationId}`)
      && (!provider || key.startsWith(`${provider}:`))) keys.push(key)
  }
  for (const key of keys) {
    const entry = runtime.adapters.get(key)
    try { await entry?.adapter?.stop?.() } catch { /* best effort */ }
    runtime.adapters.delete(key)
  }
  runtime.integrations.delete(integrationId)
  if (!runtime.integrations.size) runtime.delivery.clear()
}

async function startBridgeIntegration(runtime, integration) {
  if (!integration?.id) throw new Error('integration required')
  const owner = integrationUserId(integration)
  const current = owner ? getIntegrationCredentialsById({ userId: owner, id: integration.id }) : null
  if (current?.provider === integration.provider) integration = current
  const provider = integration.provider
  const key = adapterKey(provider, integration.id)
  await stopBridgeIntegration(runtime, integration.id)
  runtime.integrations.set(integration.id, integration)
  runtime.bindings.set(integration.id, integrationUserId(integration) ? bridgeBinding({
    userId: integrationUserId(integration), integrationId: integration.id, provider,
  }) : null)
  if (runtime.bindings.get(integration.id)) {
    const scope = { userId: integrationUserId(integration), integrationId: integration.id, provider }
    if (!runtime.started.has(integration.id)) {
      recoverInterruptedBridgeReceipts(scope)
      runtime.started.add(integration.id)
    }
    retireUnverifiedBridgeRoutes({ ...scope, bindingHash: runtime.bindings.get(integration.id) })
  }
  const factory = runtime.adapterFactories[provider]
  if (!factory) {
    runtime.adapters.set(key, { status: 'unsupported', adapter: null, error: null })
    return { ok: true, status: 'unsupported' }
  }
  const entry = { status: 'starting', adapter: null, error: null }
  runtime.adapters.set(key, entry)
  try {
    const adapter = await factory({
      integration,
      onMessage: (message) => receiveExternalMessage(runtime, {
        ...message, integrationId: integration.id, provider,
      }, { waitForReply: false }),
    })
    entry.adapter = adapter
    await adapter?.start?.()
    entry.status = adapterStartedStatus(provider, integration.config)
    runtime.delivery.activate()
    return { ok: true, status: entry.status }
  } catch (error) {
    entry.status = 'error'
    entry.error = error?.message || String(error)
    return { ok: false, status: entry.status, error: entry.error }
  }
}

async function dispatchBridgeReceipt(runtime, receipt, message) {
  let attempted = false
  try {
    if (!isBridgeReceiptAuthorized(runtime, receipt)) {
      transitionBridgeReceipt(receipt.id, 'dispatching', 'blocked', { reason: 'binding_or_contact_changed' })
      return
    }
    const { user_id: userId, integration_id: integrationId, provider, chat_id: chatId,
      external_user_id: externalUserId } = receipt
    const integration = runtime.integrations.get(integrationId)
    const text = await buildInboundText(runtime, {
      userId, integrationId, provider, text: message.text, attachments: message.attachments || [],
    })
    if (!isBridgeReceiptAuthorized(runtime, receipt)) {
      transitionBridgeReceipt(receipt.id, 'dispatching', 'blocked', { reason: 'binding_or_contact_changed' })
      return
    }
    const bridgeSession = ensureBridgeSession(runtime, {
      integration, provider, chatId, externalUserId, senderName: cleanString(message.senderName),
      bindingHash: receipt.binding_hash,
    })
    attempted = true
    const dispatch = await dispatchUserMessage({
      channelId: bridgeSession.channelId, userId, text, terminalReplyOnly: true,
    })
    transitionBridgeReceipt(receipt.id, 'dispatching', dispatch.jobIds?.length ? 'waiting' : 'unavailable', {
      channelId: bridgeSession.channelId, messageId: dispatch.messageId,
      reason: dispatch.jobIds?.length ? null : 'no_agent_target',
    })
    runtime.delivery.activate()
  } catch {
    transitionBridgeReceipt(receipt.id, 'dispatching', attempted ? 'unknown' : 'unavailable', {
      reason: attempted ? 'dispatch_outcome_unknown' : 'dispatch_unavailable',
    })
  } finally {
    if (!['waiting', 'sending'].includes(getBridgeReceipt(receipt.id)?.state)) runtime.delivery.forget(receipt.id)
  }
}

function refusedInbound(reason) {
  const blocked = ['contact_blocked', 'private_scope_required'].includes(reason)
  return {
    ok: true, replied: false, deliveryState: blocked ? 'blocked' : 'unavailable',
    ...(blocked ? { blocked: true, parked: false } : {}),
    // No receipt was admitted, so never imply that this was durably queued.
    dropped: true, reason,
  }
}

function claimInboundMessage({ integration, userId, integrationId, provider, chatId, externalUserId,
  senderName, bindingHash, message, eventId, providerMessageId }) {
  const db = getDb()
  return db.transaction(() => {
    const contact = getBridgeContact({ userId, integrationId, provider, externalUserId })
    const inboundPolicy = cleanString(integrationConfig(integration)?.inboundPolicy || 'contacts')
    const blocked = contact?.status === 'blocked'
    const untrusted = !blocked && inboundPolicy !== 'open' && contact?.status !== 'allowed'
    const payload = untrusted ? sanitizedInboundPayload(message, provider) : null
    const oversize = payload && Buffer.byteLength(JSON.stringify(payload), 'utf8') > 65_536
    const intakeClass = blocked || oversize ? 'blocked' : untrusted ? 'parked' : 'trusted'
    const claim = claimBridgeReceipt({
      userId, integrationId, provider, chatId, externalUserId, bindingHash,
      eventId, providerMessageId, isGroup: false, intakeClass,
    })
    if (claim.duplicate) return claim
    if (claim.refused) return { refused: oversize ? 'parked_payload_too_large' : claim.refused }
    if (!untrusted) return claim
    // Claim and parked payload commit together. A capacity check cannot admit
    // several unknown messages before any of them become parked.
    const parked = parkBridgeMessage({
      userId, integrationId, provider, chatId, externalUserId, senderName, payload,
    })
    if (!transitionBridgeReceipt(claim.receipt.id, 'dispatching', 'parked', { parkingId: parked.id })) {
      throw new Error('receipt state changed')
    }
    return { receipt: getBridgeReceipt(claim.receipt.id), parked }
  }).immediate()
}

function approvedReceiptForDispatch(runtime, receipt, scope) {
  const current = receipt?.id && getBridgeReceipt(receipt.id)
  if (!current || current.state !== 'dispatching' || current.user_id !== scope.userId
    || current.integration_id !== scope.integrationId || current.provider !== scope.provider
    || current.chat_id !== scope.chatId || current.external_user_id !== scope.externalUserId
    || current.binding_hash !== scope.bindingHash || current.is_group !== 0) {
    throw Object.assign(new Error('Approved bridge receipt binding changed'), { statusCode: 409 })
  }
  if (!isBridgeReceiptAuthorized(runtime, current)) {
    transitionBridgeReceipt(current.id, 'dispatching', 'blocked', { reason: 'binding_or_contact_changed' })
    runtime.delivery.forget(current.id)
    return { receipt: getBridgeReceipt(current.id), alreadyTerminal: true }
  }
  return { receipt: current }
}

async function receiveExternalMessage(runtime, message = {}, { waitForReply = true, approvedReceipt = null } = {}) {
  const integrationId = cleanString(message.integrationId)
  const provider = cleanString(message.provider)
  const chatId = stableProviderId(message.chatId)
  if (!integrationId || !provider || !chatId) throw new Error('integrationId + provider + chatId required')
  const integration = runtime.integrations.get(integrationId)
  if (!integration?.enabled || integration.provider !== provider) {
    throw Object.assign(new Error('integration is not running for this provider'), { statusCode: 409 })
  }
  // A provider must positively verify one-to-one chat semantics and sender.
  // Neither open policy nor approval of a sender grants the rest of a group
  // access to local task output. Never park/authorize ambiguous group input.
  const externalUserId = stableProviderId(message.externalUserId)
  if (message.isGroup !== false || !externalUserId) return refusedInbound('private_scope_required')
  const providerMessageId = stableProviderId(message.messageId)
  const eventId = stableProviderId(message.eventId) || (providerMessageId ? `message:${providerMessageId}` : null)
  if (!eventId) return refusedInbound('provider_identity_required')
  const userId = integrationUserId(integration)
  const bindingHash = runtime.bindings.get(integrationId)
  if (!bindingHash || bridgeBinding({ userId, integrationId, provider }) !== bindingHash) {
    throw Object.assign(new Error('integration binding changed'), { statusCode: 409 })
  }
  if (!runtime.adapters.get(adapterKey(provider, integrationId))?.adapter?.sendMessage) {
    throw Object.assign(new Error('bridge adapter unavailable'), { statusCode: 503 })
  }
  const senderName = cleanString(message.senderName).slice(0, 256)
  const scope = { userId, integrationId, provider, chatId, externalUserId, bindingHash }
  const claim = approvedReceipt
    ? approvedReceiptForDispatch(runtime, approvedReceipt, scope)
    : claimInboundMessage({ integration, ...scope, senderName, message, eventId, providerMessageId })
  if (claim.refused) return refusedInbound(claim.refused)
  const receipt = claim.receipt
  if (claim.duplicate || claim.alreadyTerminal) {
    if (!['parked', 'dispatching', 'waiting', 'sending'].includes(receipt.state)) runtime.delivery.forget(receipt.id)
    return { ...publicBridgeReceipt(receipt), ...(claim.duplicate ? { duplicate: true } : {}) }
  }
  runtime.delivery.pruneIntegration(integrationId)
  runtime.delivery.remember(receipt, message)
  if (claim.parked) {
    try {
      createNotification({
        userId,
        kind: 'approval',
        title: `New ${platformLabel(provider)} contact`,
        body: `${senderName || externalUserId} sent a message. Allow and deliver it?`,
        link: `/access?bridgeParkingId=${encodeURIComponent(claim.parked.id)}`,
        data: { bridgeParkingId: claim.parked.id, integrationId, provider, externalUserId },
      })
    } catch { /* parked receipt is durable even if the notification failed */ }
    return publicBridgeReceipt(receipt)
  }
  // Webhooks and polling acknowledge durable intake, not model work. An
  // interruption before dispatch completion remains uncertain, never replayed.
  const process = dispatchBridgeReceipt(runtime, receipt, message)
  if (!waitForReply) {
    void process.catch(() => {})
    return publicBridgeReceipt(getBridgeReceipt(receipt.id))
  }
  await process
  return runtime.delivery.waitForReceipt(receipt.id, runtime.replyTimeoutMs)
}
async function allowAndDeliver(runtime, { userId, parkingId } = {}) {
  let parked = getParkedBridgeMessage({ userId, id: parkingId })
  if (!parked) return null
  expireBridgeParking({ userId, integrationId: parked.integrationId, provider: parked.provider })
  runtime.delivery.pruneIntegration(parked.integrationId)
  parked = getParkedBridgeMessage({ userId, id: parkingId })
  if (parked.status === 'delivered') return { ok: true, parked, alreadyDelivered: true }
  if (parked.status !== 'parked') return { ok: false, parked, error: `message is ${parked.status}` }
  const integration = runtime.integrations.get(parked.integrationId)
  const receipt = getParkingReceipt(userId, parkingId)
  const binding = runtime.bindings.get(parked.integrationId)
  if (!integration?.enabled || integrationUserId(integration) !== userId || integration.provider !== parked.provider
    || !binding || bridgeBinding({ userId, integrationId: parked.integrationId, provider: parked.provider }) !== binding
    || !receipt || receipt.is_group !== 0 || parked.payload?.isGroup !== false
    || receipt.state !== 'parked' || receipt.binding_hash !== binding
    || receipt.integration_id !== parked.integrationId || receipt.provider !== parked.provider
    || receipt.chat_id !== parked.chatId || receipt.external_user_id !== parked.externalUserId) {
    return { ok: false, parked, error: 'integration binding or receipt changed' }
  }
  const claimed = getDb().transaction(() => {
    if (!hasTrustedBridgeCapacity({ userId, integrationId: parked.integrationId, provider: parked.provider })) return 'full'
    const contact = getBridgeContact({
      userId, integrationId: parked.integrationId, provider: parked.provider, externalUserId: parked.externalUserId,
    })
    if (contact?.status === 'blocked') return false
    const updated = transitionParkedBridgeMessage({ userId, id: parkingId, from: 'parked', to: 'delivering' })
    if (!updated) return false
    if (!transitionBridgeReceipt(receipt.id, 'parked', 'dispatching')) throw new Error('receipt state changed')
    setBridgeContactStatus({
      userId, integrationId: parked.integrationId, provider: parked.provider,
      externalUserId: parked.externalUserId, displayName: parked.senderName, status: 'allowed',
    })
    return true
  }).immediate()
  if (claimed === 'full') return { ok: false, error: 'trusted bridge inbox is full; retry later' }
  if (!claimed) return { ok: false, error: 'message state changed; refresh and retry' }
  try {
    const delivered = await receiveExternalMessage(runtime, {
      ...parked.payload, integrationId: parked.integrationId, provider: parked.provider,
      chatId: parked.chatId, externalUserId: parked.externalUserId, senderName: parked.senderName,
    }, { approvedReceipt: receipt })
    const dispatched = !!delivered.messageId
    const updated = transitionParkedBridgeMessage({
      userId, id: parkingId, from: 'delivering', to: dispatched ? 'delivered' : 'failed',
      error: dispatched ? null : 'agent dispatch not confirmed',
    })
    return { ok: dispatched, delivered, parked: updated }
  } catch (error) {
    transitionParkedBridgeMessage({
      userId, id: parkingId, from: 'delivering', to: 'failed', error: 'agent dispatch not confirmed',
    })
    throw error
  }
}

function rejectParked(runtime, { userId, parkingId } = {}) {
  const parked = getParkedBridgeMessage({ userId, id: parkingId })
  if (!parked) return null
  if (parked.status !== 'parked') return { ok: false, parked, error: `message is ${parked.status}` }
  return getDb().transaction(() => {
    const updated = transitionParkedBridgeMessage({ userId, id: parkingId, from: 'parked', to: 'rejected' })
    if (!updated) return { ok: false, error: 'message state changed' }
    setBridgeContactStatus({
      userId, integrationId: parked.integrationId, provider: parked.provider,
      externalUserId: parked.externalUserId, displayName: parked.senderName, status: 'blocked',
    })
    runtime.delivery.pruneIntegration(parked.integrationId)
    return { ok: true, parked: updated }
  })()
}

function stopAllBridges(runtime) {
  runtime.bindings.clear()
  runtime.delivery.clear()
  const operations = [...runtime.adapters.keys()].map(async (key) => {
    const entry = runtime.adapters.get(key)
    try { await entry?.adapter?.stop?.() } catch { /* best effort */ }
    runtime.adapters.delete(key)
  })
  return Promise.all(operations).then(() => { runtime.integrations.clear() })
}

export function createSocialBridgeManager({
  adapterFactories = {
    telegram: createTelegramBridgeAdapter,
    feishu: createFeishuBridgeAdapter,
    qq: createQQBridgeAdapter,
    wechat_personal: createWechatIlinkBridgeAdapter,
    wechat: createWechatIlinkBridgeAdapter,
  },
  describeAttachments = describeImageAttachments || noopDescribeAttachments,
  replyTimeoutMs = 60_000,
} = {}) {
  const runtime = {
    adapterFactories,
    describeAttachments,
    replyTimeoutMs,
    adapters: new Map(),
    integrations: new Map(),
    bindings: new Map(),
    started: new Set(),
  }
  runtime.delivery = createBridgeDeferredDelivery(runtime)
  return {
    startIntegration: (integration) => startBridgeIntegration(runtime, integration),
    hasIntegration: (integrationId) => runtime.integrations.has(integrationId),
    stopIntegration: (integrationId, provider = null) => (
      stopBridgeIntegration(runtime, integrationId, provider)
    ),
    stopAll: () => stopAllBridges(runtime),
    receiveExternalMessage: (message, { waitForReply = true } = {}) => receiveExternalMessage(runtime, message, { waitForReply }),
    allowAndDeliver: (input) => allowAndDeliver(runtime, input),
    rejectParked: (input) => rejectParked(runtime, input),
    // Legacy API retained as a fail-closed result. Only the deferred worker may
    // prepare a terminal reply and acquire the durable sending claim.
    sendReply: async () => ({ ok: false, error: 'Bridge replies require durable deferred delivery' }),
    getStatus: ({ userId } = {}) => {
      if (!userId) return []
      return [...runtime.integrations.values()].filter((integration) => integrationUserId(integration) === userId)
        .flatMap((integration) => {
          const entry = runtime.adapters.get(adapterKey(integration.provider, integration.id))
          return entry ? [getPublicBridgeStatus(integration, entry)] : []
        })
    },
  }
}

export const socialBridgeManager = createSocialBridgeManager()
