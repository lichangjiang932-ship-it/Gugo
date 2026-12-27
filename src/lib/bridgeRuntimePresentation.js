import { getSocialBridgeCapability, getSocialBridgeTransport } from '../../shared/socialBridgeCapabilities.js'

const STATUS_KEYS = Object.freeze({
  polling: 'bridgePolling',
  awaiting_webhook: 'bridgeAwaitingWebhook',
  connecting: 'bridgeConnecting',
  connected: 'bridgeSocketConnected',
  reconnecting: 'bridgeReconnecting',
  error: 'bridgeRuntimeError',
  stopped: 'bridgeStopped',
  starting: 'bridgeConnecting',
  unsupported: 'bridgeUnsupported',
})

export function bridgeRuntimePresentation(provider, integration, byId) {
  const capability = getSocialBridgeCapability(provider)
  if (!capability) return { key: 'bridgeUnsupported', tone: 'neutral' }
  if (!integration) return null
  const status = byId?.[integration.id]
  const transport = getSocialBridgeTransport(provider, integration.config)
  if (integration.enabled === false) return { key: 'disabled', tone: 'neutral' }
  if (byId == null) return { key: 'bridgeStatusUnknown', tone: 'neutral' }
  if (!status || status.transport !== transport) return { key: 'bridgeSavedNotRunning', tone: 'neutral' }
  // A socket is connected only after confirmed SDK readiness. An old API's
  // generic "connected" flag or a credential probe cannot prove that.
  if (status.status === 'connected' && transport !== 'websocket') return { key: 'bridgeStatusUnknown', tone: 'neutral' }
  const key = Object.hasOwn(STATUS_KEYS, status.status) ? STATUS_KEYS[status.status] : 'bridgeStatusUnknown'
  return { key, tone: key === 'bridgeSocketConnected' ? 'success' : key === 'bridgeRuntimeError' ? 'danger' : 'neutral' }
}
