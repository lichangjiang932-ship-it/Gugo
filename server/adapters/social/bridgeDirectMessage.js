import { stableProviderId } from './bridgeEventIdentity.js'

// This boundary uses provider-specific metadata after authenticated intake.
// isGroup=false is a positive claim of a direct user conversation; group,
// channel, conflicting and unidentified envelopes must never get that claim.
function present(value) {
  return value !== undefined && value !== null && value !== ''
}

function stringId(value) {
  return typeof value === 'string' ? stableProviderId(value) : null
}

function telegramUserId(value) {
  const id = stableProviderId(value)
  return id && /^[1-9][0-9]{0,15}$/.test(id) && Number.isSafeInteger(Number(id)) ? id : null
}

export function isTelegramDirectMessage(update, message) {
  const chat = message?.chat
  const sender = message?.from
  const userId = telegramUserId(sender?.id)
  // Bot API user dialog IDs are user IDs, unlike group/channel dialog IDs.
  // Edited messages have a different update_id but are not a new user
  // command. A task may have already run for the original message.
  return update?.message === message && !present(update?.edited_message) && !present(update?.channel_post) &&
    chat?.type === 'private' && (!present(chat.is_direct_messages) || chat.is_direct_messages === false) &&
    sender?.is_bot === false && !present(message?.sender_chat) &&
    !present(message?.business_connection_id) && !!userId && telegramUserId(chat.id) === userId
}

export function isFeishuDirectMessage(event) {
  const message = event?.message
  const sender = event?.sender
  return message?.chat_type === 'p2p' && sender?.sender_type === 'user' &&
    !!stringId(message.chat_id) && !!stringId(sender.sender_id?.open_id || sender.sender_id?.user_id || sender.sender_id?.union_id)
}

// C2C and group member IDs are distinct in the QQ API. A missing group ID
// does not turn a group/channel/interaction event into a C2C message.
export function qqDirectUserId(body, data = body?.d) {
  if (body?.t !== 'C2C_MESSAGE_CREATE' || data !== body.d || !data || typeof data !== 'object') return null
  if (['group_openid', 'group_id', 'guild_id', 'channel_id', 'member'].some(key => present(data[key])) ||
      present(data.author?.member_openid) || (present(data.author?.bot) && data.author.bot !== false)) return null
  const userId = stringId(data.author?.user_openid)
  if (!userId || (present(data.user_openid) && stringId(data.user_openid) !== userId)) return null
  return userId
}

// Tencent's authenticated iLink getUpdates message model identifies user (1)
// and bot (2) messages; group_id is present for group conversations. Recipient
// is optional in the protocol type, but a conflicting recipient is rejected.
export function isWechatIlinkDirectMessage(message, botId = '') {
  const from = stringId(message?.from_user_id)
  if (message?.message_type !== 1 || !from || /@(?:im\.bot|chatroom)$/i.test(from)) return false
  if (['group_id', 'groupId', 'group_openid', 'chatroom_id', 'chatroomId'].some(key => present(message[key])) ||
      [message.is_group, message.isGroup].some(value => value !== undefined && value !== null && value !== false)) return false
  if (!present(message.to_user_id)) return true
  const to = stringId(message.to_user_id)
  return !!to && (botId ? to === botId : /@im\.bot$/i.test(to))
}
