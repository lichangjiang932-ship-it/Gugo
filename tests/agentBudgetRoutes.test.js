import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'gugo-agent-budget-'))
process.env.APP_DB_PATH = join(dir, 'app.db')
process.env.GUGO_HOME = dir
const { closeDb } = await import('../server/db.js')
const { createBuiltinHttpCapabilities } = await import('../server/core/builtinHttpCapabilities.js')
const { upsertSession } = await import('../server/services/sessionStore.js')
const { upsertModelProvider } = await import('../server/services/modelProviderStore.js')
const { issueTestSession } = await import('./helpers/testAuth.js')

test.after(() => {
  closeDb()
  rmSync(dir, { recursive: true, force: true })
})

const owner = issueTestSession()
const other = issueTestSession()
upsertSession({ id: 'owned', userId: owner.userId, title: 'Budget' })
const provider = upsertModelProvider({
  userId: owner.userId,
  provider: { key: 'local', label: 'Local', baseUrl: 'http://localhost:1234/v1', models: ['alpha'] },
})
const env = { GUGO_HOME: dir }
const path = '/api/agent/budget'
const selection = { sessionId: 'owned', modelName: 'alpha', modelProviderId: provider.id }
const response = {
  ok: true, model: 'alpha', effort: 'high', effortLevels: ['low', 'high'],
  plan: { budgetSummary: 'alpha high', maxTokens: 8192, thinkingParams: { reasoning_effort: 'high' },
    estimatedInputTokens: 120, remainingTokens: 40000 },
  source: 'session',
}

async function request({ token = owner.token, method = 'GET', fields = selection, raw,
  runtimeEnv = env, sessionBudget = assert.fail, language } = {}) {
  const routes = createBuiltinHttpCapabilities({ getEnv: () => runtimeEnv, sessionBudget })
  const req = Readable.from([raw ?? JSON.stringify(fields)])
  req.method = method
  req.url = method === 'GET' ? path + '?' + new URLSearchParams(fields) : path
  req.headers = token ? { authorization: 'Bearer ' + token } : {}
  if (language) req.headers['accept-language'] = language
  const route = routes.find(entry => entry.match(req))
  assert.equal(route?.id, 'builtin.agent-budget')
  assert.equal(route.match({ url: path + '/extra' }), false)
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(body) },
  }
  await route.handle(req, res)
  if (res.status !== 200) {
    assert.equal(res.body.ok, false)
    assert.ok(res.body.error)
  }
  return res
}

test('budget errors follow the UI language and preserve local capacity failures', async () => {
  const invalid = await request({ method: 'POST', language: 'en-US,en;q=0.9' })
  assert.equal(invalid.status, 400)
  assert.match(invalid.body.error, /reasoning effort/)
  const result = await request({ language: 'en', sessionBudget: async ({ locale }) => {
    assert.equal(locale, 'en')
    throw Object.assign(new RangeError('Insufficient output budget.'), {
      code: 'CONTEXT_LENGTH_EXCEEDED', modelRequestOutcome: 'not_sent',
    })
  } })
  assert.equal(result.status, 413)
  assert.equal(result.body.error, 'Insufficient output budget.')
})

test('GET reads the owned session and ignores effort and identity overrides', async () => {
  const calls = []
  const res = await request({
    fields: { ...selection, effort: 'low', userId: other.userId },
    sessionBudget: async input => { calls.push(input); return response },
  })
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, response)
  assert.deepEqual(calls, [{ ...selection, userId: owner.userId, effort: undefined, env }])
})

test('POST accepts an empty session and a configured provider key', async () => {
  const fields = { ...selection, sessionId: '', modelProviderId: provider.key, effort: 'high' }
  const calls = []
  const res = await request({ method: 'POST', fields,
    sessionBudget: async input => { calls.push(input); return response },
  })
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, response)
  assert.deepEqual(calls, [{ ...fields, userId: owner.userId, env }])
})

test('a reserved draft can set effort before the first request, but cannot use another owner’s session', async () => {
  const sessionId = 'd6069476-db51-41e6-b8fd-86b42279b21d'
  const fields = { ...selection, sessionId, effort: 'low' }
  const options = { method: 'POST', fields, sessionBudget: async () => response }
  assert.equal((await request(options)).status, 200)
  upsertSession({ id: sessionId, userId: other.userId, title: 'Other' })
  assert.equal((await request(options)).status, 404)
})

test('invalid requests never reach the runtime', async () => {
  const calls = []
  const sessionBudget = async input => { calls.push(input); return response }
  for (const method of ['GET', 'POST']) {
    const fields = { ...selection, effort: 'high' }
    for (const [options, status] of [
      [{ token: '' }, 401],
      [{ token: other.token }, 404],
      [{ fields: { ...fields, sessionId: 'missing' } }, 404],
      [{ token: other.token, fields: { ...fields, sessionId: '' } }, 400],
      [{ fields: { ...fields, modelName: 'unknown' } }, 400],
      [{ fields: { ...fields, modelProviderId: 'unknown' } }, 400],
    ]) {
      const res = await request({ method, fields, ...options, sessionBudget })
      assert.equal(res.status, status)
    }
  }
  for (const raw of ['{', 'null', '[]', '{}', '{"effort":"high","sessionId":{}}']) {
    assert.equal((await request({ method: 'POST', raw, sessionBudget })).status, 400)
  }
  assert.equal((await request({ method: 'DELETE', sessionBudget })).status, 405)
  assert.deepEqual(calls, [])
})

test('same-name models require a specific provider and reject mismatched pairs', async () => {
  const runtimeEnv = {
    ...env,
    MODEL_PROVIDERS: 'second',
    MODEL_PROVIDER_SECOND_BASE_URL: 'http://localhost:5678/v1',
    MODEL_PROVIDER_SECOND_MODELS: 'alpha,beta',
  }
  const calls = []
  const options = { runtimeEnv, sessionBudget: async input => { calls.push(input); return response } }
  for (const fields of [{ modelName: 'alpha' }, { ...selection, modelName: 'beta' }]) {
    assert.equal((await request({ ...options, fields })).status, 400)
  }
  assert.deepEqual(calls, [])
  const fields = { ...selection, modelProviderId: 'second' }
  assert.equal((await request({ ...options, fields })).status, 200)
  assert.deepEqual(calls, [{ ...fields, userId: owner.userId, effort: undefined, env: runtimeEnv }])
})

test('legacy endpoint validates its allowlist and maps runtime errors', async () => {
  const runtimeEnv = { ...env, MODEL_BASE_URL: 'http://localhost:1234/v1', MODEL_NAME: 'beta' }
  const options = { token: other.token, runtimeEnv, fields: { sessionId: '', modelName: 'beta' } }
  const invalid = await request({ ...options, fields: { modelName: 'unknown' } })
  assert.equal(invalid.status, 400)
  const bad = await request({ ...options, method: 'POST', fields: { ...options.fields, effort: 'invalid' },
    sessionBudget: async () => { throw Object.assign(new Error('unsupported effort'), { statusCode: 400 }) },
  })
  assert.equal(bad.status, 400)
  assert.deepEqual(bad.body, { ok: false, error: 'unsupported effort' })
  const failed = await request({ ...options, sessionBudget: async () => { throw new Error('secret') } })
  assert.equal(failed.status, 500)
  assert.doesNotMatch(failed.body.error, /secret/)
})
