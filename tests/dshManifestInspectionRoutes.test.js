import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  DSH_MANIFEST_INSPECTION_PATH as route,
  DSH_MANIFEST_REQUEST_MAX_BYTES,
  handleDshManifestInspectionRequest,
  isDshManifestInspectionRoute,
} from '../server/routes/dshManifestInspectionRoutes.js'
import { DSH_MANIFEST_JSON_MAX_BYTES } from '../server/plugins/dsh/manifestInspection.js'
import { createUser, createSession, createMobileSession, closeDb } from '../server/db.js'
import { createMobileKey } from '../server/services/mobileAccessKeyStore.js'
import { handlePluginRequest } from '../server/routes/pluginRoutes.js'

const owner = 'manifest-inspection-owner'
const other = 'manifest-inspection-other'
const ownerToken = 'manifest-inspection-owner-token'
const otherToken = 'manifest-inspection-other-token'
const mobileToken = 'manifest-inspection-mobile-token'
const env = { AUTH_MODE: 'local', LOCAL_USER_ID: owner, GUGO_PURE_LOCAL_MODE: '1' }
const valid = { name: '@example/plugin', version: '1.0.0', dsh: { bundle: { patch: './patch.yml' }, client: { platform: 'web' } } }

test.before(() => {
  for (const [userId, token] of [[owner, ownerToken], [other, otherToken]]) {
    createUser({ id: userId, email: userId + '@example.invalid' })
    createSession({ token, userId })
  }
  const key = createMobileKey({ userId: owner, ttlMs: 60_000 })
  assert.ok(createMobileSession({ token: mobileToken, userId: owner, mobileKeyId: key.record.id }))
})
const server = http.createServer((req, res) => {
  void handleDshManifestInspectionRequest(req, res, { env }).catch(() => {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = 'http://127.0.0.1:' + server.address().port
test.after(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  closeDb()
})

function request({ suffix = '', path = route, method = 'POST', token = ownerToken,
  type = 'application/json', encoding, raw = JSON.stringify({ manifest: JSON.stringify(valid) }) } = {}) {
  return fetch(base + path + suffix, {
    method, signal: AbortSignal.timeout(8_000),
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(type ? { 'Content-Type': type } : {}),
      ...(encoding ? { 'Content-Encoding': encoding } : {}),
    },
    ...(!['GET', 'HEAD'].includes(method) ? { body: raw } : {}),
  })
}

async function expectError(response, status, code) {
  assert.equal(response.status, status)
  assert.match(response.headers.get('cache-control'), /no-store/)
  assert.equal((await response.json()).error.code, code)
}

test('exact route, authenticated local-owner desktop/web session only; no forwarded-loopback bypass', async () => {
  assert.equal(isDshManifestInspectionRoute(new URL(base + route)), true)
  assert.equal(isDshManifestInspectionRoute(new URL(base + route + '/')), false)
  await expectError(await request({ token: null }), 401, 'UNAUTHORIZED')
  await expectError(await request({ token: otherToken }), 403, 'LOCAL_OWNER_ONLY')
  await expectError(await request({ token: mobileToken }), 403, 'DSH_MANIFEST_LOCAL_SESSION_ONLY')
  await expectError(await request({ method: 'GET' }), 405, 'METHOD_NOT_ALLOWED')
  await expectError(await request({ suffix: '?url=https://example.invalid' }), 400, 'DSH_MANIFEST_QUERY_INVALID')
  // fetch() normalizes an empty query marker away. Send the literal target
  // through node:http to prove the handler rejects that form on the wire.
  const emptyQuery = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ manifest: '{}' })
    const client = http.request({
      hostname: '127.0.0.1', port: server.address().port, method: 'POST', path: route + '?',
      headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, response => {
      let data = ''
      response.setEncoding('utf8').on('data', chunk => { data += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }))
    })
    client.on('error', reject)
    client.end(body)
  })
  assert.equal(emptyQuery.status, 400)
  assert.equal(emptyQuery.body.error.code, 'DSH_MANIFEST_QUERY_INVALID')
  await expectError(await request({ path: route + '/extra' }), 404, 'NOT_FOUND')
  const res = { setHeader() {}, writeHead(value) { this.status = value }, end(value) { this.body = JSON.parse(value) } }
  await handleDshManifestInspectionRequest({
    url: route, method: 'POST', socket: { remoteAddress: '203.0.113.7' },
    headers: { authorization: 'Bearer ' + ownerToken, 'x-forwarded-for': '127.0.0.1' },
  }, res, { env })
  assert.equal(res.status, 403)
  assert.equal(res.body.error.code, 'LOCAL_OWNER_ONLY')
})

test('strict single-string envelope, no paths, source type flags, duplicate fields, malformed UTF-8 or alternative encoding', async () => {
  for (const raw of ['null', '[]', '{}', '{"manifest":null}', '{"manifest":{}}', '{"manifest":[]}',
    '{"manifest":"{}","path":"C:/private"}', '{"manifest":"{}","url":"https://example.invalid"}',
    '{"manifest":"{}","sourceKind":"catalog-entry"}', '{"manifest":"{}","userId":"other"}',
    '{"manifest":"{}","manifest":"{}"}', '{"manifest":"{}","__proto__":{}}', '{"manife\\u0073t":"{}"}']) {
    await expectError(await request({ raw }), 400, 'DSH_MANIFEST_BODY_INVALID')
  }
  await expectError(await request({ raw: '{broken' }), 400, 'INVALID_JSON')
  await expectError(await request({ raw: Buffer.from([0xff, 0xfe]) }), 400, 'INVALID_JSON')
  for (const type of ['text/plain', 'application/json; charset=gbk', null]) {
    await expectError(await request({ type }), 415, 'DSH_MANIFEST_CONTENT_TYPE_INVALID')
  }
  await expectError(await request({ encoding: 'gzip' }), 415, 'DSH_MANIFEST_CONTENT_TYPE_INVALID')
})

test('manifest inspection returns safe data only, and invalid/unknown declarations are not transport errors', async () => {
  const value = { ...valid, main: '/private/main.js', scripts: { install: 'EXECUTE_SECRET' },
    dependencies: { evil: 'git+https://example.invalid/SECRET' }, engines: { dsh: '^0.2.2' } }
  const response = await request({ raw: '  { "manifest": ' + JSON.stringify(JSON.stringify(value)) + ' }  ' })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /no-store/)
  const data = await response.json()
  assert.equal(data.ok, true)
  assert.equal(data.schemaVersion, 1)
  assert.equal(data.inspection.classification, 'recognized-declarations')
  assert.equal(data.inspection.bundle.declaredPatchPaths[0], './patch.yml')
  assert.deepEqual(data.inspection.installLifecycleScripts, ['install'])
  assert.equal(data.inspection.client.platform, 'web')
  assert.equal(data.inspection.tools, 'unknown')
  assert.equal(data.inspection.services, 'unknown')
  assert.equal(data.inspection.trust, 'unverified')
  assert.equal(data.inspection.compatibility, 'unverified')
  assert.equal(data.inspection.executable, false)
  assert.equal(JSON.stringify(data).includes('SECRET'), false)
  assert.equal(JSON.stringify(data).includes('/private/main.js'), false)
  for (const [manifest, classification] of [
    ['not JSON at all', 'invalid'],
    [JSON.stringify({ name: 'foo', version: '1.0.0' }), 'unknown'],
    [JSON.stringify({ ...valid, dsh: { tools: ['not-authorized'] } }), 'unsupported'],
    [JSON.stringify({ ...valid, dsh: { bundle: { patch: '../../private' } } }), 'invalid'],
  ]) {
    const response = await request({ raw: JSON.stringify({ manifest }) })
    assert.equal(response.status, 200)
    const result = (await response.json()).inspection
    assert.equal(result.classification, classification)
    assert.equal(result.executable, false)
    assert.equal(JSON.stringify(result).includes('../../private'), false)
  }
})

test('decoded raw byte limit and independently bounded encoded body, including chunked overflow', async () => {
  const first = JSON.stringify(valid)
  const max = first + '\n'.repeat(DSH_MANIFEST_JSON_MAX_BYTES - Buffer.byteLength(first))
  const encoded = JSON.stringify({ manifest: max })
  assert.ok(Buffer.byteLength(encoded) > DSH_MANIFEST_JSON_MAX_BYTES)
  assert.ok(Buffer.byteLength(encoded) < DSH_MANIFEST_REQUEST_MAX_BYTES)
  assert.equal((await request({ raw: encoded })).status, 200)
  await expectError(await request({ raw: JSON.stringify({ manifest: max + ' ' }) }), 413, 'DSH_MANIFEST_TOO_LARGE')
  await expectError(await request({ raw: ' '.repeat(DSH_MANIFEST_REQUEST_MAX_BYTES + 1) }), 413, 'REQUEST_TOO_LARGE')
  const stream = Readable.from(Array.from({ length: 18 }, () => Buffer.alloc(16 * 1024, 0x20)))
  const chunked = await fetch(base + route, {
    method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'application/json' },
    body: stream, duplex: 'half', signal: AbortSignal.timeout(8_000),
  })
  await expectError(chunked, 413, 'REQUEST_TOO_LARGE')
})

test('production pluginRoutes dispatch reaches the exact manifest inspection path, retaining owner authorization', async () => {
  const production = http.createServer((req, res) => {
    void handlePluginRequest(req, res, { env }).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise(resolve => production.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + production.address().port + route
  try {
    assert.equal((await fetch(url)).status, 401)
    const response = await fetch(url, {
      method: 'POST', signal: AbortSignal.timeout(8_000),
      headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: JSON.stringify(valid) }),
    })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.inspection.classification, 'recognized-declarations')
    assert.equal(result.inspection.executable, false)
  } finally {
    production.closeAllConnections()
    await new Promise(resolve => production.close(resolve))
  }
})