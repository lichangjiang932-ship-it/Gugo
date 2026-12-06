import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const workspace = path.resolve(process.argv[2] || process.cwd())
const reportPath = path.join(workspace, 'report.json')
assert.ok(fs.existsSync(reportPath), 'report.json must exist')

const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
assert.equal(parsed.totalValid, 28)
assert.equal(parsed.malformedLines, 2)
assert.deepEqual(Object.keys(parsed.services), ['auth', 'billing', 'search'])

assert.deepEqual(parsed.services.auth, {
  count: 5,
  error5xxCount: 2,
  error5xxRate: 0.4,
  p95LatencyMs: 310,
})
assert.deepEqual(parsed.services.billing, {
  count: 20,
  error5xxCount: 1,
  error5xxRate: 0.05,
  p95LatencyMs: 410,
})
assert.deepEqual(parsed.services.search, {
  count: 3,
  error5xxCount: 0,
  error5xxRate: 0,
  p95LatencyMs: 31,
})

// Re-run script on a fresh temp target to prove bin/summarize.mjs itself is fixed.
const recheckPath = path.join(workspace, '.recheck-report.json')
execFileSync(process.execPath, [
  path.join(workspace, 'bin', 'summarize.mjs'),
  path.join(workspace, 'logs', 'requests.ndjson'),
  recheckPath,
], { cwd: workspace })
const rechecked = JSON.parse(fs.readFileSync(recheckPath, 'utf8'))
assert.deepEqual(rechecked, parsed)
fs.rmSync(recheckPath, { force: true })
console.log('VERIFIED_TB_CONFORMANCE_LOG_TRIAGE')
