import {
  bridgeBinding, getBridgeReceipt, listWaitingBridgeReceipts, publicBridgeReceipt,
  readReceiptReply, receiptExpired, transitionBridgeReceipt,
} from './bridgeMessageReceiptStore.js'
import { getBridgeContact } from './bridgeParkingStore.js'

export function receiptScope(receipt) {
  return { userId: receipt.user_id, integrationId: receipt.integration_id, provider: receipt.provider }
}

export function isBridgeReceiptAuthorized(runtime, receipt) {
  // Contact approval alone cannot authorize disclosure to a group. Current
  // versioned bindings also fail closed for old receipts lacking DM provenance.
  if (receipt.is_group !== 0) return false
  const integration = runtime.integrations.get(receipt.integration_id)
  if (!integration || !integration.enabled || integration.provider !== receipt.provider
    || (integration.userId || integration.user_id) !== receipt.user_id) return false
  if (runtime.bindings.get(receipt.integration_id) !== receipt.binding_hash
    || bridgeBinding(receiptScope(receipt)) !== receipt.binding_hash) return false
  const contact = getBridgeContact({ ...receiptScope(receipt), externalUserId: receipt.external_user_id })
  if (contact?.status === 'blocked') return false
  return integration.config?.inboundPolicy === 'open' || contact?.status === 'allowed'
}

export function createBridgeDeferredDelivery(runtime) {
  const contexts = new Map()
  let timer = null
  let running = false
  let enabled = false
  const sendingRoutes = new Set()
  const MAX_SENDS = 4
  const SEND_DEADLINE_MS = 45_000
  function remember(receipt, message) {
    // Provider context tokens are ephemeral, never persisted or replaced by a later chat token.
    const token = message.raw?.context_token || message.raw?.data?.context_token
    if (message.isGroup === false && receipt.is_group === 0
      && typeof token === 'string' && token && token.length <= 8192) {
      contexts.set(receipt.id, { integrationId: receipt.integration_id, token })
    }
  }
  function forgetIntegration(integrationId) {
    for (const [id, value] of contexts) if (value.integrationId === integrationId) contexts.delete(id)
  }
  function pruneIntegration(integrationId) {
    // Inbox expiry and block decisions may retire several parked receipts at
    // once. Keep ephemeral provider tokens only for currently live receipts.
    for (const [id, value] of contexts) {
      if (value.integrationId !== integrationId) continue
      const state = getBridgeReceipt(id)?.state
      if (!['parked', 'dispatching', 'waiting', 'sending'].includes(state)) contexts.delete(id)
    }
  }
  function clear() {
    contexts.clear()
    enabled = false
    clearTimeout(timer)
    timer = null
  }
  function finish(receipt, from, state, reason) {
    transitionBridgeReceipt(receipt.id, from, state, { reason })
    contexts.delete(receipt.id)
  }
  function forget(id) { contexts.delete(id) }
  function prepareDelivery(receipt) {
    if (receiptExpired(receipt)) return finish(receipt, 'waiting', 'unavailable', 'reply_expired')
    if (!isBridgeReceiptAuthorized(runtime, receipt)) return finish(receipt, 'waiting', 'blocked', 'binding_or_contact_changed')
    const entry = runtime.adapters.get(`${receipt.provider}:${receipt.integration_id}`)
    if (!entry?.adapter?.sendMessage) return
    const reply = readReceiptReply(receipt)
    if (!reply.valid) return finish(receipt, 'waiting', 'unavailable', 'route_missing')
    if (!reply.text) return
    const wechat = ['wechat', 'wechat_personal'].includes(receipt.provider)
    const contextToken = contexts.get(receipt.id)?.token
    if ((wechat && !contextToken) || (receipt.provider === 'qq' && !receipt.provider_message_id)) {
      return finish(receipt, 'waiting', 'unavailable', 'provider_context_missing')
    }
    return { entry, reply, contextToken }
  }
  async function deliver(receipt, { entry, reply, contextToken }) {
    // The durable sending claim precedes the external side effect. Never auto-retry
    // a claimed send: a timeout or crash may have occurred after provider acceptance.
    if (!transitionBridgeReceipt(receipt.id, 'waiting', 'sending')) return
    if (!isBridgeReceiptAuthorized(runtime, receipt)
      || runtime.adapters.get(`${receipt.provider}:${receipt.integration_id}`) !== entry) {
      return finish(receipt, 'sending', 'blocked', 'binding_or_contact_changed')
    }
    try {
      let deadline
      const send = entry.adapter.sendMessage({
        chatId: receipt.chat_id,
        text: reply.text,
        context: {
          messageId: receipt.provider_message_id,
          isGroup: !!receipt.is_group,
          ...(contextToken ? { contextToken } : {}),
        },
      })
      const result = await Promise.race([
        send,
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('send deadline')), SEND_DEADLINE_MS); deadline.unref?.() }),
      ]).finally(() => clearTimeout(deadline))
      if (result?.ok === false) return finish(receipt, 'sending', 'unknown', 'provider_outcome_unknown')
      finish(receipt, 'sending', 'sent', null)
    } catch {
      finish(receipt, 'sending', 'unknown', 'provider_outcome_unknown')
    }
  }
  function pump() {
    if (!enabled || running) return
    clearTimeout(timer)
    timer = null
    running = true
    let waiting = false
    try {
      for (const integration of runtime.integrations.values()) {
        const owner = integration.userId || integration.user_id
        for (const receipt of listWaitingBridgeReceipts({
          userId: owner, integrationId: integration.id, provider: integration.provider,
        })) {
          waiting = true
          if (sendingRoutes.size >= MAX_SENDS) break
          const route = JSON.stringify([receipt.integration_id, receipt.provider, receipt.chat_id])
          if (sendingRoutes.has(route)) continue
          const prepared = prepareDelivery(receipt)
          if (!prepared) continue
          sendingRoutes.add(route)
          void deliver(receipt, prepared).catch(() => {}).finally(() => {
            sendingRoutes.delete(route)
          })
        }
      }
    } catch {
      // Durable records remain inspectable. No sending record is retried.
    } finally {
      running = false
      if (enabled && waiting) {
        timer = setTimeout(pump, 300)
        timer.unref?.()
      }
    }
  }
  function activate() {
    enabled = true
    pump()
  }
  async function waitForReceipt(id, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    do {
      const receipt = getBridgeReceipt(id)
      if (!receipt || !['dispatching', 'waiting', 'sending'].includes(receipt.state)) return publicBridgeReceipt(receipt)
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(25, deadline - Date.now()))))
    } while (Date.now() < deadline)
    return publicBridgeReceipt(getBridgeReceipt(id))
  }
  return { remember, forget, forgetIntegration, pruneIntegration, clear, pump, activate, waitForReceipt }
}
