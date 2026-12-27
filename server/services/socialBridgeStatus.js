import { getSocialBridgeTransport } from '../../shared/socialBridgeCapabilities.js'

const WS_STATUSES = new Set(['connecting', 'connected', 'reconnecting', 'error', 'stopped'])

export function adapterStartedStatus(provider, config) {
  const transport = getSocialBridgeTransport(provider, config)
  if (transport === 'polling') return 'polling'
  if (transport === 'webhook') return 'awaiting_webhook'
  if (transport === 'websocket') return 'connecting'
  return 'unsupported'
}

// Fixed allowlisted projection. Credentials, provider error strings and raw
// callback payloads never cross the per-account status endpoint boundary.
export function getPublicBridgeStatus(integration, entry) {
  const transport = getSocialBridgeTransport(integration.provider, integration.config)
  let status = entry.status
  if (transport === 'websocket' && status !== 'error' && status !== 'unsupported') {
    try {
      const readiness = entry.adapter?.getStatus?.()?.status
      if (WS_STATUSES.has(readiness)) status = readiness
    } catch {
      status = 'error'
    }
  }
  return {
    integrationId: integration.id,
    provider: integration.provider,
    transport,
    status,
    error: status === 'error' ? 'BRIDGE_RUNTIME_ERROR' : null,
  }
}
