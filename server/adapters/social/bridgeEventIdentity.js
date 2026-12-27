// IDs, not content or timestamps, identify provider retries. Unsafe JS numbers
// are deliberately rejected instead of rounding uint64 identifiers.
export function stableProviderId(value) {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) return null
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const id = String(value).trim()
  return id && id.length <= 256 && !/\p{Cc}/u.test(id) ? id : null
}

export function telegramEventIdentity(update, message) {
  const messageId = stableProviderId(message?.message_id)
  const updateId = stableProviderId(update?.update_id)
  return { messageId, eventId: updateId ? `update:${updateId}` : messageId ? `message:${messageId}` : null }
}

export function messageEventIdentity(messageId) {
  const id = stableProviderId(messageId)
  return { messageId: id, eventId: id ? `message:${id}` : null }
}
