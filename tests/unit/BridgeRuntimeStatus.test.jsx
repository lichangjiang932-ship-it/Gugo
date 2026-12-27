import test from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { BridgeRuntimeBadge, BridgeSetupHint, BridgeTransportSelect } from '../../src/components/integrations/BridgeRuntimeStatus.jsx'
import { bridgeRuntimePresentation } from '../../src/lib/bridgeRuntimePresentation.js'
import { manualIntegrationValues } from '../../src/lib/accessManualCredentials.js'
import { emptyIntegrationForm } from '../../src/components/integrations/integrationFormUtils.js'
import accessTranslations from '../../src/i18n/domains/access.js'

const t = (key) => accessTranslations.en[key.replace('access.', '')] || key

test('credential test success cannot impersonate a connected bridge', () => {
  const integration = { id: 'tg', enabled: true, config: {}, lastTest: { ok: true } }
  assert.deepEqual(bridgeRuntimePresentation('telegram', integration, {}), { key: 'bridgeSavedNotRunning', tone: 'neutral' })
  assert.deepEqual(bridgeRuntimePresentation('telegram', integration, null), { key: 'bridgeStatusUnknown', tone: 'neutral' })
  assert.deepEqual(bridgeRuntimePresentation('telegram', integration, { tg: { status: 'connected', transport: 'polling' } }), { key: 'bridgeStatusUnknown', tone: 'neutral' })
  const polling = renderToStaticMarkup(<BridgeRuntimeBadge provider="telegram" integration={integration} byId={{ tg: { status: 'polling', transport: 'polling' } }} t={t} />)
  assert.match(polling, /Polling started/)
  assert.match(polling, /unverified/)
  assert.doesNotMatch(polling, /text-success/)
  assert.equal(bridgeRuntimePresentation('telegram', { ...integration, enabled: false }, null).key, 'disabled')
  assert.equal(bridgeRuntimePresentation('dingtalk', integration, {}).key, 'bridgeUnsupported')
})

test('Feishu selection preserves legacy webhook and recommends explicit local connection for new app', () => {
  const legacy = renderToStaticMarkup(<BridgeTransportSelect provider="feishu" config={{}} onChange={() => {}} t={t} />)
  assert.match(legacy, /value="webhook" selected=""/)
  const fresh = emptyIntegrationForm('feishu', {})
  assert.equal(fresh.config.mode, 'websocket')
  const newSelector = renderToStaticMarkup(<BridgeTransportSelect provider="feishu" config={fresh.config} onChange={() => {}} t={t} />)
  assert.match(newSelector, /value="websocket" selected=""/)
  assert.deepEqual(manualIntegrationValues('feishu', { appId: 'fixture', mode: 'websocket', appSecret: 'fixture-secret' }), { config: { appId: 'fixture', mode: 'websocket' }, secret: { appSecret: 'fixture-secret' } })
  assert.equal(manualIntegrationValues('feishu', { mode: 'webhook' }).config.mode, 'webhook')
  assert.equal(manualIntegrationValues('telegram', { mode: 'webhook' }).config.mode, 'webhook')
  const socketHint = renderToStaticMarkup(<BridgeSetupHint provider="feishu" config={fresh.config} showSafety t={t} />)
  assert.match(socketHint, /No public callback/)
  assert.match(socketHint, /contact approval/)
  const qrHint = renderToStaticMarkup(<BridgeSetupHint provider="feishu" config={{ authSource: 'qr' }} t={t} />)
  assert.match(qrHint, /Configure/)
  assert.match(qrHint, /HTTPS callback/)
  const socket = { id: 'socket', enabled: true, config: fresh.config }
  assert.equal(bridgeRuntimePresentation('feishu', socket, { socket: { status: 'connected', transport: 'websocket' } }).tone, 'success')
  assert.equal(bridgeRuntimePresentation('feishu', socket, { socket: { status: 'connected', transport: 'webhook' } }).tone, 'neutral')
})
