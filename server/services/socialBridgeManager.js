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
  transitionBridgeReceipt, recoverInterruptedBridgeReceipts,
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

function updateBridgeSessionTouch({ sessionId, externalUserId, senderName }) {
  getDb().prepare(`
    UPDATE bridge_sessions
    SET external_user_id = COALESCE(?, external_user_id),
        external_username = COALESCE(?, external_username),
        updated_at = ?
    WHERE id = ?
  `).run(externalUserId || null, senderName || null, now(), sessionId)
}

function resolveBridgeAgent(runtime, { userId, config }) {
  const wanted = cleanString(config?.defaultAgentId || config?.agentId)
  if (wanted) {
    const agent = getAgent({ userId, id: wanted })
    if (agent) return agent
  }
  return ensureDefaultAgent({ userId })
}

function ensureBridgeSession(runtime, {
  integration,
  provider,
  chatId,
  chatType,
  externalUserId,
  senderName,
  isGroup,
}) {
  const userId = integrationUserId(integration)
  if (!userId) throw new Error('integration userId required')
  const integrationId = integration.id
  const existing = getSessionByExternal({ userId, integrationId, provider, chatId })
  if (existing && getChannel({ userId, channelId: existing.channelId })) {
    updateBridgeSessionTouch({ sessionId: existing.id, externalUserId, senderName })
    return existing
  }
  const config = integrationConfig(integration)
  const agent = resolveBridgeAgent(runtime, { userId, config })
  const channel = createChannel({
    userId,
    name: [platformLabel(provider), isGroup ? 'group' : 'dm', senderName || chatId]
      .filter(Boolean).join(' / '),
    kind: isGroup ? 'group' : 'dm',
    agentIds: [agent.id],
    defaultAgentId: agent.id,
  })
  return insertBridgeSession({
    userId, integrationId, provider, chatId, chatType,
    externalUserId, senderName, channelId: channel.id,
  })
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
  if (runtime.bindings.get(integration.id) && !runtime.started.has(integration.id)) {
    recoverInterruptedBridgeReceipts({
      userId: integrationUserId(integration), integrationId: integration.id, provider,
    })
    runtime.started.add(integration.id)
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

async function sendBridgeReply(runtime, { integrationId, provider, chatId, text, context = {} }) {
  const integration = runtime.integrations.get(integrationId)
  const binding = runtime.bindings.get(integrationId)
  const entry = runtime.adapters.get(adapterKey(provider, integrationId))
  if (!integration || !binding || integration.provider !== provider || !entry?.adapter?.sendMessage
    || bridgeBinding({ userId: integrationUserId(integration), integrationId, provider }) !== binding) {
    return { ok: false, error: 'adapter is not running or binding changed' }
  }
  const result = await entry.adapter.sendMessage({ chatId, text, context })
  return result?.ok === false ? result : { ok: true }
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
      chatType: receipt.is_group ? 'group' : 'dm', isGroup: !!receipt.is_group,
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

async function receiveExternalMessage(runtime, message = {}, { waitForReply = true, approvedReceipt = null } = {}) {
  const integrationId = cleanString(message.integrationId)
  const provider = cleanString(message.provider)
  const chatId = cleanString(message.chatId)
  if (!integrationId || !provider || !chatId) throw new Error('integrationId + provider + chatId required')
  const integration = runtime.integrations.get(integrationId)
  if (!integration?.enabled || integration.provider !== provider) {
    throw Object.assign(new Error('integration is not running for this provider'), { statusCode: 409 })
  }
  const userId = integrationUserId(integration)
  const bindingHash = runtime.bindings.get(integrationId)
  if (!bindingHash || bridgeBinding({ userId, integrationId, provider }) !== bindingHash) {
    throw Object.assign(new Error('integration binding changed'), { statusCode: 409 })
  }
  if (!runtime.adapters.get(adapterKey(provider, integrationId))?.adapter?.sendMessage) {
    throw Object.assign(new Error('bridge adapter unavailable'), { statusCode: 503 })
  }
  const externalUserId = cleanString(message.externalUserId || message.userId || chatId)
  const senderName = cleanString(message.senderName)
  const config = integrationConfig(integration)
  const contact = getBridgeContact({ userId, integrationId, provider, externalUserId })
  const inboundPolicy = cleanString(config?.inboundPolicy || 'contacts')
  const claim = approvedReceipt ? { receipt: approvedReceipt, duplicate: false } : claimBridgeReceipt({
    userId, integrationId, provider, chatId, externalUserId, bindingHash,
    eventId: stableProviderId(message.eventId) || (stableProviderId(message.messageId) ? `message:${stableProviderId(message.messageId)}` : null),
    providerMessageId: stableProviderId(message.messageId), isGroup: !!message.isGroup,
  })
  const receipt = claim.receipt
  if (claim.duplicate) return { ...publicBridgeReceipt(receipt), duplicate: true }
  if (contact?.status === 'blocked') {
    transitionBridgeReceipt(receipt.id, 'dispatching', 'blocked', { reason: 'contact_blocked' })
    return publicBridgeReceipt(getBridgeReceipt(receipt.id))
  }
  runtime.delivery.remember(receipt, message)
  if (inboundPolicy !== 'open' && contact?.status !== 'allowed') {
    const parked = getDb().transaction(() => {
      const pending = parkBridgeMessage({
        userId, integrationId, provider, chatId, externalUserId, senderName,
        payload: sanitizedInboundPayload(message, provider),
      })
      if (!transitionBridgeReceipt(receipt.id, 'dispatching', 'parked', { parkingId: pending.id })) {
        throw new Error('receipt state changed')
      }
      return pending
    })()
    try {
      createNotification({
        userId,
        kind: 'approval',
        title: `New ${platformLabel(provider)} contact`,
        body: `${senderName || externalUserId} sent a message. Allow and deliver it?`,
        link: `/access?bridgeParkingId=${encodeURIComponent(parked.id)}`,
        data: { bridgeParkingId: parked.id, integrationId, provider, externalUserId },
      })
    } catch { /* parked receipt is durable even if the notification failed */ }
    return publicBridgeReceipt(getBridgeReceipt(receipt.id))
  }
  // Webhooks and polling must acknowledge durable intake, not wait for model work.
  // A crash before dispatch completion is uncertain and never redispatched blindly.
  const process = dispatchBridgeReceipt(runtime, receipt, message)
  if (!waitForReply) {
    void process.catch(() => {})
    return publicBridgeReceipt(getBridgeReceipt(receipt.id))
  }
  await process
  return runtime.delivery.waitForReceipt(receipt.id, runtime.replyTimeoutMs)
}

async function allowAndDeliver(runtime, { userId, parkingId } = {}) {
  const parked = getParkedBridgeMessage({ userId, id: parkingId })
  if (!parked) return null
  if (parked.status === 'delivered') return { ok: true, parked, alreadyDelivered: true }
  if (parked.status !== 'parked') return { ok: false, parked, error: `message is ${parked.status}` }
  const integration = runtime.integrations.get(parked.integrationId)
  const receipt = getParkingReceipt(userId, parkingId)
  const binding = runtime.bindings.get(parked.integrationId)
  if (!integration?.enabled || integrationUserId(integration) !== userId || integration.provider !== parked.provider
    || !binding || bridgeBinding({ userId, integrationId: parked.integrationId, provider: parked.provider }) !== binding
    || (receipt && (receipt.state !== 'parked' || receipt.binding_hash !== binding
      || receipt.integration_id !== parked.integrationId || receipt.provider !== parked.provider
      || receipt.chat_id !== parked.chatId || receipt.external_user_id !== parked.externalUserId))) {
    return { ok: false, parked, error: 'integration binding or receipt changed' }
  }
  const claimed = getDb().transaction(() => {
    const updated = transitionParkedBridgeMessage({ userId, id: parkingId, from: 'parked', to: 'delivering' })
    if (!updated) return false
    if (receipt && !transitionBridgeReceipt(receipt.id, 'parked', 'dispatching')) throw new Error('receipt state changed')
    setBridgeContactStatus({
      userId, integrationId: parked.integrationId, provider: parked.provider,
      externalUserId: parked.externalUserId, displayName: parked.senderName, status: 'allowed',
    })
    return true
  })()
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
    const receipt = getParkingReceipt(userId, parkingId)
    if (receipt) {
      transitionBridgeReceipt(receipt.id, 'parked', 'blocked', { reason: 'contact_blocked' })
      runtime.delivery.forget(receipt.id)
    }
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
    sendReply: (input) => sendBridgeReply(runtime, input),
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
