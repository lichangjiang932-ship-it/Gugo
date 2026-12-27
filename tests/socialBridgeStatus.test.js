import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { getSocialBridgeCapability, getSocialBridgeTransport } from '../shared/socialBridgeCapabilities.js'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-bridge-status-'))
process.env.APP_DATA_DIR = tempDir
process.env.APP_DB_PATH = path.join(tempDir, 'bridge-status.db')
const { createSocialBridgeManager } = await import('../server/services/socialBridgeManager.js')
const { listProviderRegistry } = await import('../server/services/integrationsProviderRegistry.js')
const { createBridgeRequestHandler } = await import('../server/routes/bridgeRoutes.js')
const { getPublicBridgeStatus } = await import('../server/services/socialBridgeStatus.js')
const { closeDb } = await import('../server/db.js')

test.after(() => {
  closeDb()
  fs.rmSync(tempDir, { force: true, recursive: true })
})

const goodAdapter = () => ({ start: async () => {}, stop: async () => {} })

test('bridge catalog distinguishes four transports, native API tools and credential-only providers', () => {
  const providers = listProviderRegistry()
  const bridgeIds = providers.filter((item) => item.kind === 'social' && item.bridgeSupported).map((item) => item.provider).sort()
  assert.deepEqual(bridgeIds, ['feishu', 'qq', 'telegram', 'wechat_personal'])
  for (const id of bridgeIds) {
    const meta = providers.find((item) => item.provider === id)
    assert.equal(meta.capabilityLevel, 'social_bridge')
    assert.equal(meta.integrationDepth, 'provider_bridge')
  }
  for (const id of ['slack', 'discord']) {
    const meta = providers.find((item) => item.provider === id)
    assert.equal(meta.capabilityLevel, 'native_api')
    assert.equal(meta.bridgeSupported, false)
    assert.equal(meta.bridgeTransport, null)
  }
  for (const id of ['dingtalk', 'wechat_work', 'wechat_official', 'webhook']) {
    const meta = providers.find((item) => item.provider === id)
    assert.equal(meta.integrationDepth, 'credentials_only')
    assert.equal(meta.capabilityLevel, null)
    assert.equal(meta.bridgeSupported, false)
  }
  assert.equal(getSocialBridgeTransport('feishu'), 'webhook')
  assert.equal(getSocialBridgeTransport('feishu', { mode: 'websocket' }), 'websocket')
  assert.equal(getSocialBridgeTransport('telegram'), 'polling')
  assert.equal(getSocialBridgeTransport('telegram', { mode: 'webhook' }), 'webhook')
  assert.equal(getSocialBridgeTransport('qq'), 'webhook')
  assert.equal(getSocialBridgeTransport('wechat'), 'polling')
  assert.equal(getSocialBridgeCapability('constructor'), null)
})

test('bridge manager and GET route do not expose other owners or provider secrets; polling is not verified', async () => {
  const manager = createSocialBridgeManager({ adapterFactories: {
    telegram: goodAdapter,
    feishu: goodAdapter,
    qq: () => ({ start: async () => { throw new Error('appSecret=PRIVATE_TOKEN') } }),
  } })
  const start = (id, userId, provider, config = {}) => manager.startIntegration({ id, userId, provider, enabled: true, config, secret: { appSecret: 'PRIVATE_SECRET' } })
  try {
    await start('owner1-poll', 'owner1', 'telegram')
    await start('owner1-webhook', 'owner1', 'feishu')
    await start('owner1-error', 'owner1', 'qq')
    await start('owner1-unsupported', 'owner1', 'dingtalk')
    await start('owner2-other', 'owner2', 'telegram')
    assert.deepEqual(manager.getStatus(), [])
    const one = manager.getStatus({ userId: 'owner1' })
    assert.deepEqual(one.map((item) => [item.integrationId, item.status]), [
      ['owner1-poll', 'polling'], ['owner1-webhook', 'awaiting_webhook'], ['owner1-error', 'error'], ['owner1-unsupported', 'unsupported'],
    ])
    assert.equal(one.find((item) => item.status === 'error').error, 'BRIDGE_RUNTIME_ERROR')
    assert.doesNotMatch(JSON.stringify(one), /PRIVATE_TOKEN|PRIVATE_SECRET|owner2/)
    assert.equal(manager.getStatus({ userId: 'owner2' })[0].integrationId, 'owner2-other')

    const route = createBridgeRequestHandler({
      manager,
      authenticate: (req) => req.headers.authorization === 'Bearer owner1' ? 'owner1' : null,
    })
    const call = async (authorization) => {
      const req = Readable.from([])
      req.method = 'GET'
      req.url = '/api/bridge/status?userId=owner2'
      req.headers = authorization ? { authorization } : {}
      const res = { statusCode: 0, body: '', writeHead(code) { this.statusCode = code }, write(chunk) { this.body += String(chunk) }, end(chunk = '') { this.body += String(chunk) } }
      await route(req, res)
      return res
    }
    const denied = await call(null)
    assert.equal(denied.statusCode, 401)
    const authorized = await call('Bearer owner1')
    assert.equal(authorized.statusCode, 200)
    assert.deepEqual(JSON.parse(authorized.body).status, one)
  } finally {
    await manager.stopAll()
  }
})

test('Feishu readiness uses actual adapter state only in explicit websocket mode', () => {
  let readiness = 'connecting'
  const adapter = { getStatus: () => ({ status: readiness, error: 'provider private' }) }
  const entry = { status: 'connecting', adapter }
  const socket = { id: 'socket', provider: 'feishu', config: { mode: 'websocket' } }
  assert.equal(getPublicBridgeStatus(socket, entry).status, 'connecting')
  readiness = 'connected'
  assert.equal(getPublicBridgeStatus(socket, entry).status, 'connected')
  readiness = 'reconnecting'
  assert.equal(getPublicBridgeStatus(socket, entry).status, 'reconnecting')
  readiness = 'error'
  assert.deepEqual(getPublicBridgeStatus(socket, entry), { integrationId: 'socket', provider: 'feishu', transport: 'websocket', status: 'error', error: 'BRIDGE_RUNTIME_ERROR' })
  assert.equal(getPublicBridgeStatus({ ...socket, config: {} }, { status: 'awaiting_webhook', adapter }).status, 'awaiting_webhook')
})
