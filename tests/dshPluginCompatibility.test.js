import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const tmp = fs.realpathSync.native(os.tmpdir())
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'gugo-dsh-fixture-routes-')))
assert.equal(path.dirname(root), tmp)
process.env.APP_DATA_DIR = root
process.env.APP_DB_PATH = path.join(root, 'app.db')
process.env.APP_CONFIG_PATH = path.join(root, 'config.json')
process.env.GUGO_LOAD_DOTENV = '0'
process.env.GUGO_PURE_LOCAL_MODE = '1'
delete process.env.TRUST_PROXY

const { createUser, createSession, closeDb } = await import('../server/db.js')
const { createMobileKey } = await import('../server/services/mobileAccessKeyStore.js')
const { createAppServer } = await import('../server/appServer.js')
const { handlePluginRequest } = await import('../server/routes/pluginRoutes.js')
const {
  getDshPluginCompatibility, uninstallDshFixture, createDshPluginCompatibilityService,
} = await import('../server/services/dshPluginCompatibilityService.js')
const { getBoundRuntimeTool, getRuntimeCapabilitySnapshot, replaceRuntimeCapabilitySnapshot } =
  await import('../server/core/runtimeCapabilityState.js')
const { getDynamicTool, getDynamicToolSpecRegistrationId, unregisterDynamicTool } =
  await import('../server/utils/toolSchemaDynamicRegistry.js')

const ownerId = 'dsh-fixture-owner'
const otherId = 'dsh-fixture-other'
const toolName = 'dsh_demo_greet'
const compatPath = '/api/plugins/dsh/compatibility'
const enablePath = '/api/plugins/dsh/fixture/enable'
const uninstallPath = '/api/plugins/dsh/fixture/uninstall'
const ownerToken = 'fixture-owner-token'
const otherToken = 'fixture-other-token'
const env = { AUTH_MODE: 'local', LOCAL_USER_ID: ownerId, GUGO_PURE_LOCAL_MODE: '1' }

for (const [userId, token] of [[ownerId, ownerToken], [otherId, otherToken]]) {
  createUser({ id: userId, email: userId + '@example.invalid' })
  createSession({ token, userId })
}
const server = createAppServer({ getEnv: () => env })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = 'http://127.0.0.1:' + server.address().port
test.after(async () => {
  uninstallDshFixture(ownerId)
  uninstallDshFixture(otherId)
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  closeDb()
  assert.equal(path.dirname(root), tmp)
  assert.match(path.basename(root), /^gugo-dsh-fixture-routes-[a-zA-Z0-9]+$/u)
  fs.rmSync(root, { recursive: true, force: true })
})

function request(route, { method = 'GET', token = ownerToken, raw } = {}) {
  return fetch(base + route, {
    method, signal: AbortSignal.timeout(8_000),
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(raw !== undefined ? { body: raw } : {}),
  })
}

async function assertSnapshot(response, state) {
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /no-store/)
  const body = await response.json()
  assert.deepEqual(body, {
    ok: true, schemaVersion: 1, entries: [],
    fixture: {
      name: 'greet-tool', version: 'dsh-v0.2.2-rc.5',
      revision: '9c2670d3bce5275e0d1610272958121af87787bb',
      toolName, stage: 'tool-verified', state, scope: 'runtime-session',
    },
  })
}

function registration(userId = ownerId) {
  return getDynamicTool(toolName, { userId })
}

function context(reg, userId = ownerId, signal) {
  return {
    userId, name: toolName, origin: reg.origin, source: reg.source,
    dynamicToolRegistrationId: reg.registrationId, signal,
  }
}

test('real plugin HTTP route rejects unauthorized control and unrecognized parameters before registration', async () => {
  await assertSnapshot(await request(compatPath), 'disabled')
  for (const route of [compatPath, enablePath, uninstallPath]) {
    const method = route === compatPath ? 'GET' : 'POST'
    assert.equal((await request(route, { method, token: null })).status, 401)
    assert.equal((await request(route, { method, token: otherToken })).status, 403)
    assert.equal((await request(route + '?userId=' + otherId, { method })).status, 400)
  }
  assert.equal((await request(compatPath, { method: 'POST' })).status, 405)
  assert.equal((await request(enablePath)).status, 405)
  assert.equal((await request(uninstallPath)).status, 405)
  for (const raw of ['null', '[]', '{"source":"npm:untrusted"}', '{"path":"../../outside"}',
    '{"url":"https://example.invalid"}', '{"userId":"other"}', '{"__proto__":{}}', '{invalid']) {
    assert.equal((await request(enablePath, { method: 'POST', raw })).status, 400, raw)
    assert.equal((await request(uninstallPath, { method: 'POST', raw })).status, 400, raw)
  }
  assert.equal((await request(enablePath, { method: 'POST', raw: ' '.repeat(1200) })).status, 413)
  assert.equal(registration(), null)
  assert.equal(registration(otherId), null)
})

test('a mobile handshake token cannot enable or uninstall the DSH runtime even on owner loopback', async () => {
  const key = createMobileKey({ userId: ownerId, ttlMs: 60_000 })
  const login = await request('/api/mobile/handshake', { method: 'POST', token: null, raw: JSON.stringify({ key: key.rawKey }) })
  assert.equal(login.status, 200)
  const { token } = await login.json()
  await assertSnapshot(await request(compatPath, { token }), 'disabled')
  for (const route of [enablePath, uninstallPath]) {
    const response = await request(route, { method: 'POST', token })
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'DSH_COMPATIBILITY_LOCAL_SESSION_ONLY')
  }
  assert.equal(registration(), null)
})

test('non-loopback request cannot use forwarded-loopback headers to invoke local-owner routes', async () => {
  const response = {
    setHeader() {},
    writeHead(status) { this.status = status },
    end(data) { this.data = JSON.parse(data) },
  }
  await handlePluginRequest({
    url: enablePath, method: 'POST', socket: { remoteAddress: '203.0.113.7' },
    headers: { authorization: 'Bearer ' + ownerToken, 'x-forwarded-for': '127.0.0.1' },
  }, response, { env })
  assert.equal(response.status, 403)
  assert.equal(response.data.error.code, 'LOCAL_OWNER_ONLY')
  assert.equal(registration(), null)
})

test('runtime opt-in over actual HTTP in pure-local is idempotent; same tool is owner-scoped and uninstalls', async (t) => {
  t.after(() => uninstallDshFixture(ownerId))
  await assertSnapshot(await request(enablePath, { method: 'POST' }), 'enabled')
  const registered = registration()
  assert.ok(registered)
  assert.equal(registered.origin, 'dsh-adapter')
  assert.equal(registered.source, 'dsh-greet-fixture:9c2670d3bce5275e0d1610272958121af87787bb')
  assert.equal(registered.metadata.requiresApproval, true)
  assert.equal(registered.metadata.isReadOnly, false)
  assert.equal(registered.metadata.executionMode, 'exclusive')
  assert.equal(getDynamicToolSpecRegistrationId(registered.spec), registered.registrationId)
  assert.deepEqual(registered.spec.function.parameters, {
    type: 'object', properties: { name: { type: 'string', description: 'The name to greet' } }, required: ['name'],
  })
  assert.equal(getDynamicTool(toolName), null, 'no global fixture')
  assert.equal(registration(otherId), null)
  await assertSnapshot(await request(enablePath, { method: 'POST', raw: '{}' }), 'enabled')
  assert.equal(registration().registrationId, registered.registrationId)

  // Direct calls here test only the binding/adapter boundary. Agent approval
  // and production dispatch are covered by the separate runtime suite.
  const result = await registered.exec({ name: 'Ada' }, context(registered))
  assert.deepEqual(result, { ok: true, isError: false, value: 'Hello, Ada!', content: [{ type: 'text', text: 'Hello, Ada!' }] })
  assert.equal((await registered.exec({ name: 123 }, context(registered))).code, 'INVALID_ARGS')
  for (const wrong of [context(registered, otherId), { ...context(registered), dynamicToolRegistrationId: 'stale' }, {}]) {
    assert.equal((await registered.exec({ name: 'Ada' }, wrong)).code, 'runtime_tool_binding_changed')
  }

  // A new Node process observes disabled state without any stored runtime flag.
  const restart = spawnSync(process.execPath, ['--input-type=module', '--eval',
    'import {getDshPluginCompatibility} from "./server/services/dshPluginCompatibilityService.js"; ' +
    'import {getDynamicTool} from "./server/utils/toolSchemaDynamicRegistry.js"; ' +
    'const id = "dsh-fixture-owner"; console.log(JSON.stringify([getDshPluginCompatibility(id).fixture.state,getDynamicTool("dsh_demo_greet",{userId:id})]));'],
  { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000, windowsHide: true })
  assert.equal(restart.status, 0, restart.stderr)
  assert.deepEqual(JSON.parse(restart.stdout.trim().split(/\r?\n/u).at(-1)), ['disabled', null])

  await assertSnapshot(await request(uninstallPath, { method: 'POST', raw: '{}' }), 'disabled')
  await assertSnapshot(await request(uninstallPath, { method: 'POST' }), 'disabled')
  assert.equal(registration(), null)
  assert.equal((await registered.exec({ name: 'Ada' }, context(registered))).code, 'runtime_tool_binding_changed')

  await assertSnapshot(await request(enablePath, { method: 'POST' }), 'enabled')
  const replacement = registration()
  assert.notEqual(replacement.registrationId, registered.registrationId)
  assert.equal((await registered.exec({ name: 'Ada' }, context(registered))).code, 'runtime_tool_binding_changed')
  assert.equal((await replacement.exec({ name: 'Ada' }, context(replacement))).value, 'Hello, Ada!')
})

test('two scopes remain isolated; cancellation and revoke-during-call never return stale success', async (t) => {
  const service = createDshPluginCompatibilityService()
  t.after(() => { service.uninstallFixture(ownerId); service.uninstallFixture(otherId) })
  assert.equal(service.enableFixture(ownerId).fixture.state, 'enabled')
  assert.equal(service.enableFixture(otherId).fixture.state, 'enabled')
  const first = registration()
  const other = registration(otherId)
  assert.notEqual(first.registrationId, other.registrationId)
  const controller = new AbortController()
  controller.abort()
  const cancelled = await first.exec({ name: 'Ada' }, context(first, ownerId, controller.signal))
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.cancelled, true)
  const pending = first.exec({ name: 'Ada' }, context(first))
  assert.equal(service.uninstallFixture(ownerId).fixture.state, 'disabled')
  assert.equal((await pending).code, 'runtime_tool_binding_changed')
  assert.equal(registration(), null)
  assert.equal(registration(otherId).registrationId, other.registrationId)
  assert.equal((await other.exec({ name: 'B' }, context(other, otherId))).value, 'Hello, B!')
})

test('competing owner registration never shadows or removes current tool; lost identity fails closed and can recover', async (t) => {
  const firstService = createDshPluginCompatibilityService()
  const secondService = createDshPluginCompatibilityService()
  t.after(() => { firstService.uninstallFixture(ownerId); secondService.uninstallFixture(ownerId) })
  assert.equal(firstService.enableFixture(ownerId).fixture.state, 'enabled')
  const first = registration()
  assert.equal(secondService.enableFixture(ownerId).fixture.state, 'error')
  assert.equal(secondService.uninstallFixture(ownerId).fixture.state, 'disabled')
  assert.equal(registration().registrationId, first.registrationId)
  assert.equal(unregisterDynamicTool(toolName, { userId: ownerId }), true)
  assert.equal(firstService.getCompatibility(ownerId).fixture.state, 'error')
  assert.equal((await first.exec({ name: 'Ada' }, context(first))).code, 'runtime_tool_binding_changed')
  assert.equal(firstService.uninstallFixture(ownerId).fixture.state, 'disabled')
  assert.equal(secondService.enableFixture(ownerId).fixture.state, 'enabled')
  const replacement = registration()
  assert.equal(firstService.uninstallFixture(ownerId).fixture.state, 'disabled')
  assert.equal(registration().registrationId, replacement.registrationId)
  assert.equal((await replacement.exec({ name: 'Ada' }, context(replacement))).value, 'Hello, Ada!')
  assert.equal(getDshPluginCompatibility(ownerId).fixture.state, 'disabled')
})

test('independent bound runtime capability conflict denies activation and retires an existing fixture without touching binding', async (t) => {
  const previousSnapshot = getRuntimeCapabilitySnapshot()
  const service = createDshPluginCompatibilityService()
  const competitor = Object.freeze({ exec: () => assert.fail('DSH service must never invoke another runtime capability') })
  const withConflict = {
    get: (type, slot) => type === 'tool' && slot === toolName ? competitor : null,
    effectiveBindings: [],
  }
  t.after(() => {
    service.uninstallFixture(ownerId)
    replaceRuntimeCapabilitySnapshot(previousSnapshot)
  })
  replaceRuntimeCapabilitySnapshot(withConflict)
  assert.equal(service.enableFixture(ownerId).fixture.state, 'error')
  assert.equal(registration(), null)
  assert.equal(service.uninstallFixture(ownerId).fixture.state, 'disabled')
  assert.equal(getBoundRuntimeTool(toolName), competitor)

  replaceRuntimeCapabilitySnapshot(previousSnapshot)
  assert.equal(service.enableFixture(ownerId).fixture.state, 'enabled')
  const initial = registration()
  const pending = initial.exec({ name: 'Ada' }, context(initial))
  replaceRuntimeCapabilitySnapshot(withConflict)
  assert.equal((await initial.exec({ name: 'Ada' }, context(initial))).code, 'runtime_tool_binding_changed')
  assert.equal((await pending).code, 'runtime_tool_binding_changed')
  assert.equal(service.getCompatibility(ownerId).fixture.state, 'error')
  assert.equal(registration(), null)
  assert.equal(service.uninstallFixture(ownerId).fixture.state, 'disabled')
  assert.equal(getBoundRuntimeTool(toolName), competitor)

  replaceRuntimeCapabilitySnapshot(previousSnapshot)
  assert.equal(service.enableFixture(ownerId).fixture.state, 'enabled')
  assert.notEqual(registration().registrationId, initial.registrationId)
})
