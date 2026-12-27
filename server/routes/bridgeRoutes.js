import QRCode from 'qrcode'
import { readJson, readJsonWithRaw, sendJson } from '../utils.js'
import { authenticateRequest } from '../middleware.js'
import { socialBridgeManager } from '../services/socialBridgeManager.js'
import { getBridgeWebhookIntegration, getIntegrationCredentialsById, upsertIntegration } from '../services/integrationsStore.js'
import { getWechatIlinkQrcode, pollWechatIlinkQrcode } from '../adapters/social/wechatIlinkBridge.js'
import { getParkedBridgeMessage, listParkedBridgeMessages } from '../services/bridgeParkingStore.js'
import { verifyBridgeWebhook } from '../utils/webhookVerification.js'
import { telegramEventIdentity, messageEventIdentity } from '../adapters/social/bridgeEventIdentity.js'
import { isTelegramDirectMessage, isFeishuDirectMessage, qqDirectUserId } from '../adapters/social/bridgeDirectMessage.js'

function clean(value) {
  return String(value ?? '').trim()
}

function pickName(user = {}) {
  return clean(user.name || user.nickname || user.first_name || user.username || user.open_id || user.id)
}

function normalizeTelegram(body, integrationId) {
  const msg = body.message || body.edited_message || body.channel_post || {}
  const chat = msg.chat || {}
  const from = msg.from || msg.sender_chat || {}
  const photos = Array.isArray(msg.photo) ? msg.photo : []
  const attachments = []
  if (photos.length) {
    const best = photos[photos.length - 1]
    attachments.push({
      type: 'image',
      platformRef: best.file_id,
      width: best.width,
      height: best.height,
    })
  }
  if (msg.document) {
    attachments.push({
      type: 'file',
      platformRef: msg.document.file_id,
      filename: msg.document.file_name,
      mimeType: msg.document.mime_type,
      size: msg.document.file_size,
    })
  }
  return {
    integrationId,
    provider: 'telegram',
    ...telegramEventIdentity(body, msg),
    chatId: clean(chat.id),
    externalUserId: clean(from.id),
    senderName: pickName(from),
    text: clean(msg.text || msg.caption),
    isGroup: !isTelegramDirectMessage(body, msg),
    attachments,
    raw: body,
  }
}

function parseJsonText(value, fallback = {}) {
  if (!value || typeof value !== 'string') return fallback
  try { return JSON.parse(value) } catch { return fallback }
}

function normalizeFeishu(body, integrationId) {
  const event = body.event || {}
  const message = event.message || body.message || {}
  const sender = event.sender?.sender_id || event.sender || {}
  const content = typeof message.content === 'string' ? parseJsonText(message.content) : (message.content || {})
  const msgType = message.message_type || message.msg_type
  const text = content.text || content.title || content.content || ''
  const attachments = []
  if (msgType === 'image' && content.image_key) {
    attachments.push({ type: 'image', platformRef: content.image_key, mimeType: 'image/jpeg' })
  }
  if (msgType === 'file' && content.file_key) {
    attachments.push({ type: 'file', platformRef: content.file_key, filename: content.file_name })
  }
  return {
    integrationId,
    provider: 'feishu',
    chatId: clean(message.chat_id || message.chatId || event.open_chat_id),
    externalUserId: clean(sender.open_id || sender.user_id || sender.union_id || sender.id),
    senderName: clean(event.sender?.sender_type || sender.name || sender.open_id || 'Feishu user'),
    text: clean(text),
    isGroup: body.header?.event_type !== 'im.message.receive_v1' || !isFeishuDirectMessage(event),
    ...messageEventIdentity(message.message_id),
    attachments,
    raw: body,
  }
}

function normalizeQQ(body, integrationId) {
  const data = body.d || body.data || body
  const author = data.author || data.member || {}
  const groupId = data.group_openid || data.group_id || data.guild_id || data.channel_id
  const directUserId = qqDirectUserId(body, data)
  const userId = directUserId || data.author?.member_openid || data.author?.user_openid || data.author?.id || data.user_openid || data.openid || data.user_id
  return {
    integrationId,
    provider: 'qq',
    chatId: clean(groupId || userId),
    externalUserId: clean(userId),
    senderName: pickName(author),
    text: clean(data.content || data.text || data.message),
    isGroup: directUserId === null,
    ...messageEventIdentity(data.id || data.msg_id),
    attachments: [],
    raw: body,
  }
}

function normalizeWechat(body, integrationId, provider) {
  const data = body.data || body
  const chatId = data.chatId || data.chat_id || data.conversation_id || data.from_user || data.fromUser
  const userId = data.userId || data.user_id || data.from_user || data.fromUser
  const attachments = []
  if (data.imageUrl || data.image_url) {
    attachments.push({ type: 'image', url: data.imageUrl || data.image_url })
  }
  return {
    integrationId,
    provider,
    ...messageEventIdentity(data.message_id),
    chatId: clean(chatId),
    externalUserId: clean(userId),
    senderName: clean(data.senderName || data.sender_name || data.nickname || userId),
    text: clean(data.text || data.content || data.message),
    // The iLink bridge authenticates private inbound messages through polling,
    // not this generic HTTP callback format.
    isGroup: true,
    attachments,
    raw: body,
  }
}

function normalizeWebhook(provider, body, integrationId) {
  if (provider === 'telegram') return normalizeTelegram(body, integrationId)
  if (provider === 'feishu') return normalizeFeishu(body, integrationId)
  if (provider === 'qq') return normalizeQQ(body, integrationId)
  if (provider === 'wechat' || provider === 'wechat_personal') return normalizeWechat(body, integrationId, provider)
  return {
    integrationId,
    provider,
    chatId: clean(body.chatId || body.chat_id || body.from || body.userId),
    externalUserId: clean(body.userId || body.user_id || body.from),
    senderName: clean(body.senderName || body.name || body.userName),
    text: clean(body.text || body.content || body.message),
    // Unknown/custom callback schemas cannot attest a private conversation.
    isGroup: true,
    attachments: Array.isArray(body.attachments) ? body.attachments : [],
    raw: body,
  }
}

function unauthorized(res) {
  return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
}

export function createBridgeRequestHandler({
  manager = socialBridgeManager,
  authenticate = authenticateRequest,
  getWechatQrcode = getWechatIlinkQrcode,
  pollWechatQrcode = pollWechatIlinkQrcode,
  getIntegration = getBridgeWebhookIntegration,
  verifyWebhook = verifyBridgeWebhook,
} = {}) {
  return async function handleBridgeRequest(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const parts = url.pathname.split('/').filter(Boolean)

    try {
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'bridge' && parts[2] === 'webhook') {
        const provider = clean(parts[3])
        const integrationId = decodeURIComponent(parts[4] || '')
        const { body, raw } = await readJsonWithRaw(req, { maxBytes: 8 * 1024 * 1024 })
        const integration = getIntegration({ id: integrationId, provider })
        verifyWebhook({
          provider,
          headers: req.headers,
          rawBody: raw,
          body,
          integration,
        })
        if (provider === 'feishu' && integration?.config?.mode === 'websocket') {
          return sendJson(res, 409, { ok: false, error: 'Feishu WebSocket mode is active; webhook intake is disabled' })
        }
        if (provider === 'feishu' && body.challenge) {
          return sendJson(res, 200, { challenge: body.challenge })
        }
        const message = normalizeWebhook(provider, body, integrationId)
        // Verify the signature above even for ignored events, but acknowledge
        // non-private/unknown events without starting adapters or revealing
        // contact approval, session IDs, or other owner state.
        if (message.isGroup !== false || !message.externalUserId || !message.chatId) {
          return sendJson(res, 200, { ok: true })
        }
        if (manager.startIntegration && !manager.hasIntegration?.(integrationId)) {
          if (integration?.enabled) await manager.startIntegration(integration)
        }
        await manager.receiveExternalMessage(message, { waitForReply: false })
        // Providers only need an acknowledgment, not our internal receipt/channel IDs.
        return sendJson(res, 200, { ok: true })
      }

      const userId = authenticate(req)
      if (!userId) return unauthorized(res)

      if (req.method === 'GET' && url.pathname === '/api/bridge/parked') {
        const status = clean(url.searchParams.get('status') || 'parked')
        const allowed = new Set(['parked', 'delivering', 'delivered', 'rejected', 'failed', 'all'])
        if (!allowed.has(status)) return sendJson(res, 400, { ok: false, error: 'invalid parked status' })
        return sendJson(res, 200, {
          ok: true,
          messages: listParkedBridgeMessages({ userId, status, limit: url.searchParams.get('limit') }),
        })
      }

      const parkingMatch = url.pathname.match(/^\/api\/bridge\/parked\/([^/]+)\/(allow|reject)$/)
      if (req.method === 'POST' && parkingMatch) {
        const parkingId = decodeURIComponent(parkingMatch[1])
        const decision = parkingMatch[2]
        const parked = getParkedBridgeMessage({ userId, id: parkingId })
        if (!parked) return sendJson(res, 404, { ok: false, error: 'parked message not found' })
        if (decision === 'allow') {
          if (manager.startIntegration && !manager.hasIntegration?.(parked.integrationId)) {
            const integration = getIntegrationCredentialsById({ userId, id: parked.integrationId })
            if (integration?.enabled) await manager.startIntegration(integration)
          }
          const result = await manager.allowAndDeliver({ userId, parkingId })
          return sendJson(res, result?.ok === false ? 409 : 200, { ok: result?.ok !== false, result })
        }
        const result = manager.rejectParked({ userId, parkingId })
        return sendJson(res, result?.ok === false ? 409 : 200, { ok: result?.ok !== false, result })
      }

      if (req.method === 'GET' && url.pathname === '/api/bridge/status') {
        return sendJson(res, 200, { ok: true, status: manager.getStatus?.({ userId }) || [] })
      }

      if (req.method === 'GET' && url.pathname === '/api/bridge/wechat/qrcode') {
        const qr = await getWechatQrcode()
        const qrcodeUrl = await QRCode.toDataURL(qr.qrcodeText, { width: 280, margin: 2 })
        return sendJson(res, 200, { ok: true, qrcodeId: qr.qrcodeId, qrcodeText: qr.qrcodeText, qrcodeUrl })
      }

      if (req.method === 'POST' && url.pathname === '/api/bridge/wechat/qrcode/status') {
        const body = await readJson(req)
        const result = await pollWechatQrcode({ qrcodeId: body.qrcodeId })
        if (result.status === 'confirmed' && result.botToken) {
          const integration = upsertIntegration({
            userId,
            id: body.integrationId || undefined,
            provider: 'wechat_personal',
            name: body.name || 'WeChat Personal',
            enabled: true,
            config: {
              botId: result.botId || '',
              baseUrl: result.baseUrl || '',
              defaultAgentId: body.defaultAgentId || '',
            },
            secret: { botToken: result.botToken },
          })
          const full = getIntegrationCredentialsById({ userId, id: integration.id })
          if (full?.enabled) await manager.startIntegration?.(full)
          return sendJson(res, 200, { ok: true, status: result.status, integration })
        }
        return sendJson(res, 200, { ok: true, ...result })
      }
    } catch (err) {
      return sendJson(res, err?.statusCode || 400, {
        ok: false,
        error: err?.message || 'bridge error',
        ...(err?.code ? { code: err.code } : {}),
      })
    }

    return sendJson(res, 404, { ok: false, error: 'unknown bridge route' })
  }
}

export const handleBridgeRequest = createBridgeRequestHandler()
