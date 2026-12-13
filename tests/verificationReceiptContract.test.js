import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  RECEIPT_SCHEMA_VERSION,
  REQUIRED_GATE_NAMES,
  computeManifestAggregateSha256,
  inspectEvidenceInventory,
  validateVerificationReceipt,
  verifyReceiptDirectory,
} from '../scripts/verify-frozen-release.mjs'
import { selectAffectedTests } from '../scripts/select-affected-tests.mjs'
import { licenseAllowed } from '../scripts/licenseExpression.mjs'

function makeValidBundle() {
  const manifest = {
    '.nvmrc': 'a'.repeat(64),
    'server/index.js': 'b'.repeat(64),
  }
  const agg = computeManifestAggregateSha256(manifest)
  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: 'synthetic-frozen-snapshot',
    generatedAt: new Date().toISOString(),
    generatorScript: 'scripts/verify-frozen-release.mjs',
    runtime: {
      nodeVersion: 'v22.20.0',
      nodeModuleAbi: 127,
      nodeExecPath: '/usr/bin/node',
      nvmrcPin: '22',
      nvmrcAligned: true,
      platform: 'win32',
      osRelease: '10.0.22631',
      cpuModel: 'Test CPU',
      cpuCount: 8,
      totalMemGb: 32,
    },
    baseline: {
      branch: 'feat/test',
      headCommit: 'c'.repeat(40),
      codeCommitted: true,
      uncommittedEntriesAtVerification: 0,
      pushed: false,
    },
    executionConfig: {
      testConcurrency: 1,
      windowsDefaultBatchSize: 50,
      perBatchIsolatedTempRoots: true,
      windowsIsolatedConcurrencyDefault: 1,
      consecutiveFullRuns: 1,
      ciParityProfile: 'windows-ci-serial',
    },
    frozenSource: {
      manifest: 'frozen-source.json',
      fileCount: Object.keys(manifest).length,
      aggregateSha256Before: agg,
      aggregateSha256After: agg,
      hashesUnchanged: true,
      changedDuringRun: [],
    },
    ciJobParity: {
      'test (windows-latest, Node 22)': { status: 'verified_local', note: 'TEST_CONCURRENCY=1' },
    },
    allGatesPassed: true,
    gates: REQUIRED_GATE_NAMES.map((name) => ({
      name,
      command: name === 'full-test-suite' ? 'npm test' : `npm run ${name}`,
      exitCode: 0,
      durationMs: 100,
      ...(name === 'full-test-suite' ? { testFiles: 1240, pass: 10344, fail: 0 } : {}),
    })),
  }
  return { receipt, manifest }
}

test('validateVerificationReceipt accepts complete CI-parity receipts and rejects tampering, drift, staleness, and non-serial win32 runs', () => {
  const { receipt, manifest } = makeValidBundle()
  assert.deepEqual(validateVerificationReceipt(receipt, manifest), { ok: true, errors: [] })

  // Tampered manifest entry must fail SHA-256 verification.
  const tamperedManifest = { ...manifest, 'server/index.js': 'd'.repeat(64) }
  const tamperRes = validateVerificationReceipt(receipt, tamperedManifest)
  assert.equal(tamperRes.ok, false)
  assert.ok(tamperRes.errors.some((e) => e.includes('manifest SHA-256 mismatch')))

  // Non-serial Windows concurrency fails CI-parity check.
  const parallelWin = structuredClone(receipt)
  parallelWin.executionConfig.testConcurrency = 4
  const concRes = validateVerificationReceipt(parallelWin, manifest)
  assert.equal(concRes.ok, false)
  assert.ok(concRes.errors.some((e) => e.includes('testConcurrency must be 1 on win32')))

  // Stale receipt fails maxAgeDays guard.
  const stale = structuredClone(receipt)
  stale.generatedAt = '2025-01-01T00:00:00.000Z'
  const staleRes = validateVerificationReceipt(stale, manifest, { maxAgeDays: 30 })
  assert.equal(staleRes.ok, false)
  assert.ok(staleRes.errors.some((e) => e.includes('stale')))

  // Non-zero gate fails even if allGatesPassed was hand-edited to true.
  const brokenGate = structuredClone(receipt)
  brokenGate.gates.find((g) => g.name === 'lint').exitCode = 1
  const gateRes = validateVerificationReceipt(brokenGate, manifest)
  assert.equal(gateRes.ok, false)
  assert.ok(gateRes.errors.some((e) => e.includes('gate lint failed')))

  // Live workspace drift fails strict-head validation.
  const driftRes = validateVerificationReceipt(receipt, manifest, {
    liveScope: { aggregateSha256: 'e'.repeat(64) },
  })
  assert.equal(driftRes.ok, false)
  assert.ok(driftRes.errors.some((e) => e.includes('drifted')))
})

test('verifyReceiptDirectory validates on-disk receipt + frozen-source.json bundles', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-receipt-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { receipt, manifest } = makeValidBundle()
  fs.writeFileSync(path.join(dir, 'verification.json'), JSON.stringify(receipt, null, 2))
  fs.writeFileSync(path.join(dir, 'frozen-source.json'), JSON.stringify(manifest, null, 2))
  assert.deepEqual(verifyReceiptDirectory(dir), { ok: true, errors: [] })
})

test('license gates require all conjuncts while permitting a complete alternative', () => {
  const allowed = new Set(['MIT', 'Zlib'])
  assert.equal(licenseAllowed('(MIT AND GPL-3.0-only)', allowed), false)
  assert.equal(licenseAllowed('(MIT OR GPL-3.0-only) AND Zlib', allowed), true)
  assert.equal(licenseAllowed('MIT OR GPL-3.0-only AND Unknown', allowed), true)
  assert.equal(licenseAllowed('(MIT OR GPL-3.0-only) AND Unknown', allowed), false)
  assert.equal(licenseAllowed('MIT OR (Zlib', allowed), false)
})

test('selectAffectedTests maps changed source files to directly affected fast behavioral tests', () => {
  const root = process.cwd()
  assert.deepEqual(selectAffectedTests(['docs/DEBT.md', 'README.md'], { root }), [])

  const compactionTests = selectAffectedTests(['server/services/contextCompactionExecution.js'], { root })
  assert.ok(compactionTests.length > 0, 'compaction edits must select behavioral tests')
  assert.ok(compactionTests.length <= 6)

  const directTest = selectAffectedTests(['tests/serverWiring.test.js'], { root })
  assert.deepEqual(directTest, ['tests/serverWiring.test.js'])
  const nested = ['tests/cli/goalCoding.e2e.test.js', 'tests/unit/WorkbenchEntry.test.jsx']
  assert.deepEqual(selectAffectedTests(nested, { root }), nested)
  assert.ok(selectAffectedTests(['src/pages/ChatSplit/rightWorkbench/WorkbenchEntry.jsx'], { root }).includes(nested[1]))
  assert.ok(selectAffectedTests(['benchmarks/shared/runGugoTask.mjs'], { root }).length > 0)
})

test('affected-test children do not inherit the committing Git repository bindings', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-affected-test-env-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'tests'))
  fs.mkdirSync(path.join(root, 'scripts'))
  fs.writeFileSync(path.join(root, 'scripts/testEnvironment.mjs'), '')
  const file = 'tests/hookProbe.test.js'
  fs.writeFileSync(path.join(root, file), `
    const assert = require('node:assert/strict')
    const test = require('node:test')
    test('hook repository variables are absent while unrelated variables remain', () => {
      for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
        assert.equal(process.env[key], undefined, key)
      }
      assert.equal(process.env.GUGO_HOOK_ENV_PROBE, 'kept')
    })
  `)
  const cli = path.resolve('scripts/select-affected-tests.mjs')
  const env = { ...process.env, GIT_DIR: 'fixture-git-dir', GIT_WORK_TREE: 'fixture-tree',
    GIT_INDEX_FILE: 'fixture-index', GIT_COMMON_DIR: 'fixture-common', GUGO_HOOK_ENV_PROBE: 'kept' }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, [cli, '--files', file, '--run'], {
    cwd: root, encoding: 'utf8', env,
  })
  assert.match(result.stdout, /selected 1 test file/u)
  assert.match(result.stdout, /hook repository variables are absent/u)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('pre-commit hook and package scripts preserve static, behavioral, and receipt verification gates', () => {
  const hook = fs.readFileSync(new URL('../.githooks/pre-commit', import.meta.url), 'utf8')
  for (const required of [
    'npm run licenses',
    'npm run audit:functions -- --check',
    'npm run deps:check',
    'npm run debt:check',
    'npm run i18n:keys',
    'node scripts/select-affected-tests.mjs --run',
  ]) {
    assert.ok(hook.includes(required), `pre-commit must retain: ${required}`)
  }
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.scripts.prepare, 'node scripts/install-git-hooks.mjs')
  assert.equal(pkg.scripts['verify:receipt'], 'node scripts/verify-frozen-release.mjs --run')
  assert.equal(pkg.scripts['verify:receipt:check'], 'node scripts/verify-frozen-release.mjs --check-latest')
})

test('every checked-in schemaVersion=2 frozen verification receipt passes machine verification', () => {
  const inventory = inspectEvidenceInventory(process.cwd())
  assert.ok(inventory.v2Receipts.length >= 1, 'at least one v2 receipt must be checked in')
  for (const entry of inventory.v2Receipts) {
    const result = verifyReceiptDirectory(entry.dir, { maxAgeDays: 90 })
    assert.deepEqual(result, { ok: true, errors: [] }, `receipt ${entry.name} failed validation: ${result.errors.join('; ')}`)
  }
})

test('inspectEvidenceInventory honestly separates v2 receipts, legacy v1 receipts, and unreceipted legacy directories', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-evidence-inv-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, 'docs', 'review-evidence')
  fs.mkdirSync(path.join(base, 'v2-dir'), { recursive: true })
  fs.mkdirSync(path.join(base, 'legacy-v1'), { recursive: true })
  fs.mkdirSync(path.join(base, 'live-eval-legacy'), { recursive: true })
  const { receipt } = makeValidBundle()
  fs.writeFileSync(path.join(base, 'v2-dir', 'verification.json'), JSON.stringify(receipt))
  fs.writeFileSync(path.join(base, 'legacy-v1', 'verification.json'), JSON.stringify({ kind: 'old' }))
  fs.writeFileSync(path.join(base, 'live-eval-legacy', 'README.md'), '# legacy live eval\n')

  const inv = inspectEvidenceInventory(root)
  assert.deepEqual(inv.v2Receipts.map((e) => e.name), ['v2-dir'])
  assert.deepEqual(inv.legacyV1Receipts.map((e) => e.name), ['legacy-v1'])
  assert.deepEqual(inv.unreceiptedLegacyDirs.map((e) => e.name), ['live-eval-legacy'])
})
