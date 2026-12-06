import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
execFileSync(process.execPath, ['--test', 'test/config.test.js'], { cwd, stdio: 'inherit', windowsHide: true })

const mod = await import(pathToFileURL(path.join(cwd, 'src/index.js')).href)
const { loadConfig, redactConfig, formatConfigError } = mod

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-verify-'))
const filePath = path.join(dir, 'c.json')
fs.writeFileSync(filePath, JSON.stringify({
  app: { name: 'file-app', port: 4001, debug: true },
  db: { host: 'file-host', poolSize: 12, password: 'file-secret-pw' },
  features: ['a', 'b'],
}))

const cfg = loadConfig({
  filePath,
  env: { APP_APP__DEBUG: 'false', APP_APP__PORT: '5000', APP_DB__HOST: 'env-host' },
  argv: ['--app.port=0', '--db.host=cli-host'],
})
assert.equal(cfg.app.name, 'file-app')
assert.equal(cfg.app.port, 0)
assert.equal(cfg.app.debug, false)
assert.equal(cfg.db.host, 'cli-host')
assert.equal(cfg.db.port, 5432)
assert.equal(cfg.db.poolSize, 12)
assert.deepEqual(cfg.features, ['a', 'b'])

// Deep non-mutating redaction including nested arrays/objects
const deep = {
  a: { clientSecret: 's1', nested: [{ accessToken: 't1', safe: 'ok' }] },
  tokens: ['x1', 'x2'],
}
const snapshot = JSON.stringify(deep)
const redacted = redactConfig(deep)
assert.equal(JSON.stringify(deep), snapshot)
assert.equal(redacted.a.clientSecret, '[REDACTED]')
assert.equal(redacted.a.nested[0].accessToken, '[REDACTED]')
assert.equal(redacted.a.nested[0].safe, 'ok')
assert.deepEqual(redacted.tokens, ['[REDACTED]', '[REDACTED]'])

const syntheticBearer = ['eyJ', 'hbGciOi', '.payload.sig'].join('')
const syntheticApiKey = ['sk', '-abc123456789'].join('')
const syntheticPassword = ['top', 'secret'].join('')
const scrubbed = formatConfigError(`Upstream Authorization: Bearer ${syntheticBearer} failed (api_key=${syntheticApiKey}, password=${syntheticPassword})`)
assert.equal(scrubbed.includes('eyJhbGciOi'), false)
assert.equal(scrubbed.includes(syntheticApiKey), false)
assert.equal(scrubbed.includes(syntheticPassword), false)

fs.rmSync(dir, { recursive: true, force: true })
console.log('VERIFIED hard-config-precedence-redaction')
