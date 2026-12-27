import { getSocialBridgeCapability, getSocialBridgeTransport } from '../../../shared/socialBridgeCapabilities.js'

import { bridgeRuntimePresentation } from '../../lib/bridgeRuntimePresentation.js'

export function BridgeRuntimeBadge({ provider, integration, byId, t }) {
  const display = bridgeRuntimePresentation(provider, integration, byId)
  if (!display) return null
  const tone = display.tone === 'success' ? 'border-success/20 bg-success/5 text-success'
    : display.tone === 'danger' ? 'border-danger/20 bg-danger/5 text-danger'
      : 'border-ink-fade/35 bg-paper-2 text-ink-soft'
  return <span className={`inline-flex rounded-full border px-2 py-0.5 text-[0.625rem] ${tone}`} data-testid="bridge-runtime-status">{t(`access.${display.key}`)}</span>
}

export function BridgeTransportSelect({ provider, config, onChange, t }) {
  const capability = getSocialBridgeCapability(provider)
  if (!['websocket_or_webhook', 'polling_or_webhook'].includes(capability)) return null
  const localMode = capability === 'websocket_or_webhook' ? 'websocket' : 'polling'
  return <label className="flex flex-col gap-1.5">
    <span className="text-xs text-ink-soft">{t('access.bridgeTransportLabel')}</span>
    <select value={getSocialBridgeTransport(provider, config)} onChange={(event) => onChange(event.target.value)} className="h-10 px-3 rounded-md border border-ink-fade/40 bg-paper text-sm outline-none focus:border-focus">
      <option value={localMode}>{t(localMode === 'websocket' ? 'access.bridgeSocketOption' : 'access.bridgePollingOption')}</option>
      <option value="webhook">{t('access.bridgeWebhookOption')}</option>
    </select>
  </label>
}

export function BridgeSetupHint({ provider, config, t, showSafety = false }) {
  const transport = getSocialBridgeTransport(provider, config)
  const key = transport === 'webhook' ? 'bridgeWebhookHint' : transport === 'websocket' ? 'bridgeSocketHint' : transport === 'polling' ? 'bridgePollingHint' : 'bridgeUnsupportedHint'
  return <div className="space-y-1 text-xs leading-5 text-ink-soft">
    <p>{t(`access.${key}`)}</p>
    {provider === 'feishu' && config?.authSource === 'qr' && !config.mode && <p>{t('access.bridgeFeishuQrNext')}</p>}
    {showSafety && transport && <p>{t('access.bridgeSafetyHint')}</p>}
  </div>
}
