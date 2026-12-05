import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadConfig, redactConfig, formatConfigError } from '../src/index.js'

test('deep merges defaults -> file -> env -> cli without wiping nested siblings or falsy values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-eval-'))
  const filePath = path.join(dir, 'config.json')
  fs.writeFileSync(filePath, JSON.stringify({
    app: { port: 4000 },
    db: { host: 'db.internal', password: 'file-password' },
    features: ['metrics'],
  }))
  const cfg = loadConfig({
    filePath,
    env: {
      APP_APP__DEBUG: 'false',
      APP_APP__PORT: '0',
      APP_DB__POOL_SIZE: '25',
      APP_AUTH__API_KEY: 'sk-live-secret-9999',
    },
    argv: ['--app.port=8080', '--db.host=cli.db'],
  })
  assert.equal(cfg.app.name, 'service')
  assert.equal(cfg.app.port, 8080)
  assert.equal(cfg.app.debug, false)
  assert.equal(cfg.db.host, 'cli.db')
  assert.equal(cfg.db.port, 5432)
  assert.equal(cfg.db.poolSize, 25)
  assert.deepEqual(cfg.features, ['metrics'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('preserves explicit port 0 from env or cli', () => {
  const cfg = loadConfig({ env: { APP_APP__PORT: '0' } })
  assert.equal(cfg.app.port, 0)
})

test('redacts nested secrets and arrays without mutating original config', () => {
  const original = {
    db: { host: 'localhost', password: 'super-secret-password' },
    auth: { apiKey: 'sk-test-123456', tokens: ['tok-a', 'tok-b'] },
    headers: [{ authorization: 'Bearer abc.def.ghi' }],
  }
  const safe = redactConfig(original)
  assert.equal(original.db.password, 'super-secret-password')
  assert.equal(original.auth.apiKey, 'sk-test-123456')
  assert.equal(safe.db.password, '[REDACTED]')
  assert.equal(safe.auth.apiKey, '[REDACTED]')
  assert.deepEqual(safe.auth.tokens, ['[REDACTED]', '[REDACTED]'])
  assert.equal(safe.headers[0].authorization, '[REDACTED]')
})

test('formatConfigError scrubs bearer tokens, sk- keys, and password params', () => {
  const msg = formatConfigError('Auth failed for Bearer secretToken123 using sk-proj-9876543210 and password=myPass!1')
  assert.equal(msg.includes('secretToken123'), false)
  assert.equal(msg.includes('sk-proj-9876543210'), false)
  assert.equal(msg.includes('myPass!1'), false)
})
