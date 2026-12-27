import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import WebSocket from 'ws'

const tmp = fs.realpathSync.native(os.tmpdir())
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'gugo-mobile-session-')))
assert.equal(path.dirname(root), tmp)
process.env.APP_DATA_DIR = root
process.env.APP_DB_PATH = path.join(root, 'app.db')
process.env.APP_CONFIG_PATH = path.join(root, 'config.json')
process.env.GUGO_LOAD_DOTENV = '0'
process.env.MOBILE_HANDSHAKE_RATE_MAX = '60'
delete process.env.TRUST_PROXY

const { getDb, closeDb, createUser, createSession, createMobileSession, getSessionByToken } = await import('../server/db.js')
const { AUTH_SESSION_TTL_MS, createAuthSessionStore } = await import('../server/services/authSessionStore.js')
const { createMobileKey, revokeMobileKey } = await import('../server/services/mobileAccessKeyStore.js')
const { handleMobileRequest } = await import('../server/routes/mobileRoutes.js')
const { handleNotificationRequest } = await import('../server/routes/notificationRoutes.js')
const { createNotification } = await import('../server/services/notificationsStore.js')
const { attachTurnWebSocketServer } = await import('../server/services/turnWebSocket.js')
const { createSchemaMigrationPlan, runSchemaMigrations, LATEST_SCHEMA_VERSION } = await import('../server/migrations/index.js')
const { LEGACY_SCHEMA_MIGRATIONS } = await import('../server/migrations/legacyCompatibility.js')
const { collectMobileSessionSchemaProblems } = await import('../server/mobileSessionSchemaContract.js')

const users = ['owner', 'other']
for (const userId of users) {
  createUser({ id: userId, email: `${userId}@mobile-fixture.invalid` })
  createSession({ token: `ordinary-${userId}`, userId })
}

const server = createServer((req, res) => {
  const handler = req.url.startsWith('/api/mobile/') ? handleMobileRequest
    : req.url.startsWith('/api/notifications/') ? handleNotificationRequest : null
  if (!handler) { res.writeHead(404); res.end(); return }
  Promise.resolve(handler(req, res)).catch(() => {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})
const wss = attachTurnWebSocketServer(server, { listEvents: async () => [] })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
test.after(async () => {
  for (const socket of wss.clients) socket.terminate()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  closeDb()
  assert.equal(path.dirname(root), tmp)
  assert.match(path.basename(root), /^gugo-mobile-session-[a-zA-Z0-9]+$/u)
  fs.rmSync(root, { recursive: true, force: true })
})

function request(route, { method = 'GET', token, body } = {}) {
  return fetch(base + route, {
    method,
    signal: AbortSignal.timeout(8_000),
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}
async function login(key) {
  const response = await request('/api/mobile/handshake', { method: 'POST', body: { key: key.rawKey } })
  assert.equal(response.status, 200)
  return response.json()
}
async function revoke(key, token = 'ordinary-owner') {
  const response = await request(`/api/mobile/access-keys/${key.record.id}`, { method: 'DELETE', token })
  return response.status
}
async function requestKeyList(token) {
  return (await request('/api/mobile/access-keys', { token })).status
}
async function streamTicket(token) {
  const response = await request('/api/notifications/stream-ticket', { method: 'POST', token })
  assert.equal(response.status, 201)
  return (await response.json()).ticket
}
function migrateThrough124(db) {
  for (const migration of createSchemaMigrationPlan(LEGACY_SCHEMA_MIGRATIONS)) {
    if (migration.version > 124) break
    const apply = () => {
      migration.up(db)
      db.prepare(`INSERT INTO meta (key,value) VALUES ('schema_version',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(migration.version))
    }
    if (migration.atomicWithVersion) db.transaction(apply).immediate()
    else apply()
  }
}

test('v125 adds a nullable key link without changing legacy auth or chat sessions', () => {
  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    migrateThrough124(db)
    db.prepare('INSERT INTO users (id,email,created_at,updated_at) VALUES (?,?,?,?)').run('old', 'legacy-mobile@example.invalid', 1, 1)
    db.prepare('INSERT INTO sessions (token,user_id,expires_at,created_at) VALUES (?,?,?,?)').run('old-auth','old', 1_000, 2)
    db.prepare('INSERT INTO sessions (token,id,user_id,title,expires_at,created_at) VALUES (?,?,?,?,?,?)')
      .run('chat','chat','old','Keep me',1_000,2)
    const before = db.prepare('SELECT * FROM sessions ORDER BY token').all()
    assert.equal(runSchemaMigrations(db), LATEST_SCHEMA_VERSION)
    assert.equal(runSchemaMigrations(db), LATEST_SCHEMA_VERSION)
    assert.deepEqual(collectMobileSessionSchemaProblems(db), [])
    assert.deepEqual(db.prepare('SELECT * FROM sessions ORDER BY token').all(), before.map(row => ({ ...row, mobile_access_key_id: null })))
    assert.equal(createAuthSessionStore(() => db).getSessionByToken('old-auth', 500).user_id, 'old')
  } finally { db.close() }
})

test('real mobile handshake caps token at its key TTL; shortening the key fails live auth before token expiry', async () => {
  const key = createMobileKey({ userId: 'owner', ttlMs: 60_000 })
  const result = await login(key)
  const row = getSessionByToken(result.token)
  assert.equal(row.mobile_access_key_id, key.record.id)
  assert.equal(row.expires_at, key.record.expiresAt)
  assert.equal(result.expiresAt, key.record.expiresAt)
  assert.equal(await requestKeyList(result.token), 200)
  assert.equal(getSessionByToken(result.token, key.record.expiresAt), null)
  getDb().prepare('UPDATE mobile_access_keys SET expires_at = ? WHERE id = ?').run(Date.now() - 1, key.record.id)
  assert.equal(getSessionByToken(result.token), null)
  assert.equal(await requestKeyList(result.token), 401)
  const unlimited = createMobileKey({ userId: 'owner' })
  const longer = await login(unlimited)
  const longerRow = getSessionByToken(longer.token)
  assert.equal(longerRow.expires_at - longerRow.created_at, AUTH_SESSION_TTL_MS)
})

test('revoking one key invalidates every linked token but not other keys or users or ordinary sessions', async () => {
  const a = createMobileKey({ userId: 'owner' })
  const b = createMobileKey({ userId: 'owner' })
  const other = createMobileKey({ userId: 'other' })
  const [first, second, keep, keepOther] = await Promise.all([a,a,b,other].map(login))
  assert.equal(await revoke(a, 'ordinary-other'), 404)
  assert.equal(await requestKeyList(first.token), 200)
  assert.equal(await revoke(a), 200)
  assert.equal(await requestKeyList(first.token), 401)
  assert.equal(await requestKeyList(second.token), 401)
  assert.equal(await requestKeyList(keep.token), 200)
  assert.equal(await requestKeyList(keepOther.token), 200)
  assert.equal(await requestKeyList('ordinary-owner'), 200)
  assert.equal(await requestKeyList('ordinary-other'), 200)
  assert.equal(getDb().prepare('SELECT count(*) AS n FROM sessions WHERE mobile_access_key_id = ?').get(a.record.id).n, 0)
  assert.equal((await request('/api/mobile/handshake', { method: 'POST', body: { key: a.rawKey } })).status, 401)
})

test('minting rechecks key ownership and state; a normal session cannot extend a mobile credential', async () => {
  const key = createMobileKey({ userId: 'owner' })
  const { token } = await login(key)
  assert.equal(createMobileSession({ token: 'wrong-owner', userId: 'other', mobileKeyId: key.record.id }), null)
  assert.throws(() => createSession({ token, userId: 'owner' }), /session token already exists/)
  revokeMobileKey({ userId: 'owner', id: key.record.id })
  assert.equal(createMobileSession({ token: 'revoked-race', userId: 'owner', mobileKeyId: key.record.id }), null)
  const removed = createMobileKey({ userId: 'owner' })
  const linked = await login(removed)
  getDb().prepare('DELETE FROM mobile_access_keys WHERE id = ?').run(removed.record.id)
  assert.equal(getSessionByToken(linked.token), null)
  assert.equal(getDb().prepare('SELECT token FROM sessions WHERE token = ?').get(linked.token), undefined)
})

test('revoked mobile sessions lose already-minted stream tickets and live SSE / WebSocket access', { timeout: 12_000 }, async () => {
  const key = createMobileKey({ userId: 'owner' })
  const { token } = await login(key)
  const activeTicket = await streamTicket(token)
  const pendingTicket = await streamTicket(token)
  const webTicket = await streamTicket('ordinary-owner')
  const sse = await request(`/api/notifications/stream?ticket=${activeTicket}`)
  assert.equal(sse.status, 200)
  const reader = sse.body.getReader()
  const first = await reader.read()
  assert.match(Buffer.from(first.value).toString(), /event: ready/)
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/realtime', ['gugo.realtime', `bearer.${token}`])
  try {
    await once(ws, 'open')
    const closed = once(ws, 'close')
    assert.equal(await revoke(key), 200)
    // A notification created after revocation must not cross the live SSE stream.
    createNotification({ userId: 'owner', title: 'not-visible-after-revoke' })
    const done = await reader.read()
    assert.equal(done.done, true, done.value && Buffer.from(done.value).toString())
    const [code] = await closed
    assert.equal(code, 1008)
    const stale = await request(`/api/notifications/stream?ticket=${pendingTicket}`)
    assert.equal(stale.status, 401)
    const web = await request(`/api/notifications/stream?ticket=${webTicket}`)
    assert.equal(web.status, 200)
    await web.body.cancel()
  } finally {
    if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
    await reader.cancel().catch(() => {})
  }
})
