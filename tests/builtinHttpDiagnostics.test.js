import assert from 'node:assert/strict'
import test from 'node:test'

import { createAppServer } from '../server/appServer.js'
import { createBuiltinHttpCapabilities } from '../server/core/builtinHttpCapabilities.js'
import { issueTestSession } from './helpers/testAuth.js'

function createResponse() {
  return {
    statusCode: null,
    body: '',
    headers: new Map(),
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value)
    },
    end(body = '') {
      this.body = String(body)
    },
    setHeader(name, value) {
      this.headers.set(String(name).toLowerCase(), String(value))
    },
  }
}

test('builtin diagnostics capability carries runtime host state through the production composition root', async () => {
  const auth = issueTestSession()
  const expectedRuntime = Object.freeze({
    turnHost: Object.freeze({
      ready: true,
      persistenceConfigured: true,
      compactionArchiveConfigured: true,
    }),
  })
  let reads = 0
  const definitions = createBuiltinHttpCapabilities({
    jobRuntime: {},
    readRuntimeDiagnostics() {
      reads += 1
      return expectedRuntime
    },
  })
  const diagnostics = definitions.find((entry) => entry.id === 'builtin.system.diagnostics')
  const res = createResponse()

  await diagnostics.handle({
    method: 'GET',
    url: '/api/system/diagnostics',
    headers: { authorization: `Bearer ${auth.token}` },
  }, res)

  assert.equal(reads, 1)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.deepEqual(body.runtime, expectedRuntime)
  assert.equal(JSON.stringify(body.runtime).includes('adapterId'), false)
  assert.equal(JSON.stringify(body.runtime).includes('portId'), false)
})

test('builtin diagnostics rejects unauthenticated requests before reading runtime state', async () => {
  let reads = 0
  const definitions = createBuiltinHttpCapabilities({
    jobRuntime: {},
    readRuntimeDiagnostics() {
      reads += 1
      return {
        lspHost: {
          enabled: true,
          providerCount: 1,
          reason: 'configured',
          code: null,
        },
      }
    },
  })
  const diagnostics = definitions.find((entry) => entry.id === 'builtin.system.diagnostics')
  const res = createResponse()

  await diagnostics.handle({
    method: 'GET',
    url: '/api/system/diagnostics',
    headers: {},
  }, res)

  assert.equal(res.statusCode, 401)
  assert.equal(reads, 0)
})


test('diagnostics receipt is authenticated, non-cacheable and separate from public liveness', async (t) => {
  const { token } = issueTestSession()
  const server = createAppServer({ getEnv: () => ({}) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const endpoint = `${base}/api/system/diagnostics`

  const health = await fetch(`${base}/api/health`)
  assert.equal(health.status, 200)
  assert.deepEqual(Object.keys(await health.json()).sort(), ['capabilities', 'kernelRevision', 'ok', 'time', 'version'])

  const denied = await fetch(endpoint)
  assert.equal(denied.status, 401)
  assert.deepEqual(await denied.json(), { error: 'Unauthorized' })

  const headers = { authorization: `Bearer ${token}` }
  const allowed = await fetch(endpoint, { headers })
  assert.equal(allowed.status, 200)
  const runtime = (await allowed.json()).runtime
  assert.deepEqual(Object.keys(runtime.build || {}).sort(), ['id', 'instanceId', 'source', 'startedAt'])
  assert.equal(allowed.headers.get('cache-control'), 'no-store')
  assert.equal(runtime.build.source, 'startup-core')
  assert.match(runtime.build.id, /^sha256:[0-9a-f]{64}$/u)
  assert.match(runtime.build.instanceId, /^[0-9a-f-]{36}$/u)
  assert.match(runtime.build.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  assert.equal(typeof runtime.turnHost.ready, 'boolean')

  const repeated = await fetch(endpoint, { headers })
  assert.deepEqual((await repeated.json()).runtime.build, runtime.build)
})
