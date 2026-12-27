// Transport capabilities of the built-in inbound/outbound adapters, not just saved credentials.
const TRANSPORTS = Object.freeze({
  telegram: 'polling_or_webhook',
  feishu: 'websocket_or_webhook',
  qq: 'webhook',
  wechat_personal: 'polling',
  wechat: 'polling', // legacy provider alias
})

export function getSocialBridgeCapability(provider) {
  return Object.hasOwn(TRANSPORTS, provider) ? TRANSPORTS[provider] : null
}

export function getSocialBridgeTransport(provider, config = {}) {
  const capability = getSocialBridgeCapability(provider)
  if (capability === 'polling_or_webhook') return config?.mode === 'webhook' ? 'webhook' : 'polling'
  if (capability === 'websocket_or_webhook') return config?.mode === 'websocket' ? 'websocket' : 'webhook'
  return capability
}
