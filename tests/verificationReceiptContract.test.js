import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  RECEIPT_SCHEMA_VERSION,
  REQUIRED_GATE_NAMES,
  capturePreview,
  computeFrozenSourceScope,
  computeManifestAggregateSha256,
  inspectEvidenceInventory,
  validateVerificationReceipt,
  verifyReceiptDirectory,
} from '../scripts/verify-frozen-release.mjs'
import { selectAffectedTests } from '../scripts/select-affected-tests.mjs'
import { licenseAllowed } from '../scripts/licenseExpression.mjs'

const preview = JSON.parse(fs.readFileSync(new URL(
  '../docs/review-evidence/production-preview-344cad8.json', import.meta.url,
), 'utf8'))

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
      headCommit: preview.sourceCommit,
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
      ...(name === 'build' ? { distIndexSha256: preview.distIndexSha256 } : {}),
      ...(name === 'verify:production-receipts' ? { report: structuredClone(preview) } : {}),
      ...(name === 'full-test-suite' ? { testFiles: 1240, pass: 10344, fail: 0 } : {}),
    })),
  }
  return { receipt, manifest }
}

test('production preview is bound to the clean build and all nine checks in a frozen receipt', (t) => {
  assert.equal(REQUIRED_GATE_NAMES.length, 17)
  assert.deepEqual(REQUIRED_GATE_NAMES.slice(-3), ['build', 'verify:production-receipts', 'full-test-suite'])
  assert.equal(preview.sourceCommit, '344cad828778bb73bd515757c4ed33edc062f236')
  assert.equal(preview.distIndexSha256, 'f44a019385bb88dc388071aee2bb8cadab727c26639161393edf325e61812a93')
  const root = tempReceiptProject(t)
  const capture = () => capturePreview(`REPORT ${path.join(root, 'report.json')}\r\n`, preview.sourceCommit, preview.distIndexSha256)
  assert.throws(capture, /missing/u)
  writeProjectFile(root, 'report.json', JSON.stringify({ ...preview, runRoot: root, assets: [], receipts: [] }))
  assert.deepEqual(capture(), preview)
  for (const mutate of [
    report => { report.sourceCommit = 'f'.repeat(40) },
    report => { report.sourceDirty = true },
    report => { report.distIndexSha256 = 'a'.repeat(64) },
    report => { report.checks.pop() },
    report => { report.checks[1] = report.checks[0] },
    report => { report.checks[0].pass = false },
    report => { delete report.checks[0].evidence },
    report => { report.pageErrors.push('renderer failed') },
    report => { report.blocked.push('external') },
    report => { report.workerExit = 1 },
  ]) {
    const { receipt, manifest } = makeValidBundle()
    mutate(receipt.gates.find(gate => gate.name === 'verify:production-receipts').report)
    assert.match(validateVerificationReceipt(receipt, manifest).errors.join(' '), /preview/u)
  }
})

test('16-gate v2 receipts are historical evidence only', () => {
  const { receipt, manifest } = makeValidBundle()
  receipt.gates = receipt.gates.filter(gate => gate.name !== 'verify:production-receipts')
  assert.match(validateVerificationReceipt(receipt, manifest).errors.join(' '), /missing required gate: verify:production-receipts/u)
  receipt.schemaVersion = 2
  assert.equal(validateVerificationReceipt(receipt, manifest).ok, true)
  const liveScope = { aggregateSha256: receipt.frozenSource.aggregateSha256Before }
  assert.match(validateVerificationReceipt(receipt, manifest, { liveScope }).errors.join(' '), /schemaVersion/u)
})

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

test('a later success cannot mask failed, duplicated or missing gate runs', () => {
  const { receipt, manifest } = makeValidBundle()
  const check = () => validateVerificationReceipt(receipt, manifest)
  receipt.gates.unshift({ ...receipt.gates[0], exitCode: 1 })
  assert.match(check().errors.join(' '), /duplicate gate: lint/u)
  receipt.gates.shift()
  const offline = receipt.gates.find((gate) => gate.name === 'eval:offline')
  offline.fail = 1
  assert.equal(check().ok, false)
  offline.fail = 0
  receipt.executionConfig.consecutiveFullRuns = 2
  assert.match(check().errors.join(' '), /missing required gate: full-test-suite-repeat/u)
  const repeat = { ...receipt.gates.at(-1), name: 'full-test-suite-repeat' }
  receipt.gates.push(repeat)
  assert.equal(check().ok, true)
  repeat.fail = 1
  assert.equal(check().ok, false)
  repeat.fail = 0
  repeat.exitCode = 1
  assert.equal(check().ok, false)
})

test('receipt freshness rejects future dates and invalid age limits', () => {
  const { receipt, manifest } = makeValidBundle()
  const nowMs = Date.parse(receipt.generatedAt)
  assert.equal(validateVerificationReceipt(receipt, manifest, { nowMs: nowMs - 86400000 }).ok, false)
  for (const maxAgeDays of [NaN, Infinity, -1]) {
    assert.equal(validateVerificationReceipt(receipt, manifest, { maxAgeDays }).ok, false)
  }
})

test('receipt CLI rejects ambiguous options before selecting a historical receipt', (t) => {
  const root = tempReceiptProject(t)
  writeProjectFile(root, 'server/index.js', 'export const a = 1')
  const bundle = receiptAt(root, 'd'.repeat(40))
  for (const args of [
    ['--check-soruce'], ['--max-age-days'], ['--max-age-days', 'invalid'],
    ['--max-age-days', '7', '--max-age-days', '30'], ['--verify'], ['--repeat'],
  ]) {
    const result = runReceiptCheck(root, '--check-latest', ...args)
    assert.equal(result.status, 2, args.join(' '))
    assert.doesNotMatch(result.stdout, /PASS/u)
  }
  assert.equal(runReceiptCheck(root, '--verify', bundle, '--max-age-days', '30').status, 0)
})

test('verifyReceiptDirectory validates on-disk receipt + frozen-source.json bundles', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-receipt-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { receipt, manifest } = makeValidBundle()
  fs.writeFileSync(path.join(dir, 'verification.json'), JSON.stringify(receipt, null, 2))
  fs.writeFileSync(path.join(dir, 'frozen-source.json'), JSON.stringify(manifest, null, 2))
  assert.deepEqual(verifyReceiptDirectory(dir), { ok: true, errors: [] })
})

test('explicit verification binds the requested directory or verification.json file', (t) => {
  const root = tempReceiptProject(t)
  writeProjectFile(root, 'server/index.js', 'export const a = 1')
  const bundle = receiptAt(root, 'd'.repeat(40))
  const verify = (target) => runReceiptCheck(root, '--verify', target)
  assert.equal(verify(bundle + '/verification.json').status, 0)
  writeProjectFile(root, bundle + '/other.json', '{}')
  for (const file of ['missing.json', 'other.json', 'frozen-source.json']) {
    const result = verify(bundle + '/' + file)
    assert.equal(result.status, 1, file)
    assert.doesNotMatch(result.stdout, /PASS/u)
  }
  fs.renameSync(path.join(root, bundle), path.join(root, bundle + '.json'))
  assert.equal(verify(bundle + '.json').status, 0)
})

test('receipt manifests stay inside their bundle and corrupt JSON returns a diagnostic', (t) => {
  const root = tempReceiptProject(t)
  const dir = path.join(root, 'bundle')
  const { receipt, manifest } = makeValidBundle()
  writeProjectFile(root, 'outside.json', JSON.stringify(manifest))
  receipt.frozenSource.manifest = '../outside.json'
  writeProjectFile(dir, 'verification.json', JSON.stringify(receipt))
  assert.equal(verifyReceiptDirectory(dir).ok, false)
  receipt.frozenSource.manifest = 'frozen-source.json'
  writeProjectFile(dir, 'verification.json', JSON.stringify(receipt))
  writeProjectFile(dir, 'frozen-source.json', '{')
  assert.match(verifyReceiptDirectory(dir).errors.join(' '), /frozen-source\.json/u)
  writeProjectFile(dir, 'verification.json', '{')
  assert.match(verifyReceiptDirectory(dir).errors.join(' '), /verification\.json/u)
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
  assert.equal(pkg.scripts['verify:receipt:source'], 'node scripts/verify-frozen-release.mjs --check-source')
})

test('every checked-in v2 and v3 frozen verification receipt passes machine verification', () => {
  const inventory = inspectEvidenceInventory(process.cwd())
  assert.ok(inventory.v2Receipts.length >= 1, 'at least one v2 receipt must be checked in')
  for (const entry of [...inventory.v2Receipts, ...inventory.v3Receipts]) {
    const result = verifyReceiptDirectory(entry.dir, { maxAgeDays: 90 })
    assert.deepEqual(result, { ok: true, errors: [] }, `receipt ${entry.name} failed validation: ${result.errors.join('; ')}`)
  }
})

test('inspectEvidenceInventory separates v3 receipts, v2 receipts, legacy v1 receipts, and unreceipted legacy directories', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-evidence-inv-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, 'docs', 'review-evidence')
  fs.mkdirSync(path.join(base, 'v2-dir'), { recursive: true })
  fs.mkdirSync(path.join(base, 'legacy-v1'), { recursive: true })
  fs.mkdirSync(path.join(base, 'live-eval-legacy'), { recursive: true })
  const { receipt } = makeValidBundle()
  writeProjectFile(base, 'v3-dir/verification.json', JSON.stringify(receipt))
  receipt.schemaVersion = 2
  receipt.gates = receipt.gates.filter(gate => gate.name !== 'verify:production-receipts')
  fs.writeFileSync(path.join(base, 'v2-dir', 'verification.json'), JSON.stringify(receipt))
  fs.writeFileSync(path.join(base, 'legacy-v1', 'verification.json'), JSON.stringify({ kind: 'old' }))
  fs.writeFileSync(path.join(base, 'live-eval-legacy', 'README.md'), '# legacy live eval\n')

  const inv = inspectEvidenceInventory(root)
  assert.deepEqual(inv.v3Receipts.map((e) => e.name), ['v3-dir'])
  assert.deepEqual(inv.v2Receipts.map((e) => e.name), ['v2-dir'])
  assert.deepEqual(inv.legacyV1Receipts.map((e) => e.name), ['legacy-v1'])
  assert.deepEqual(inv.unreceiptedLegacyDirs.map((e) => e.name), ['live-eval-legacy'])
})


test('frozen manifests include release source but not generated root release products', (t) => {
  const root = tempReceiptProject(t)
  writeProjectFile(root, 'scripts/release/package-web.mjs', 'export const version = 1')
  writeProjectFile(root, 'release/Gugo-Setup.exe', 'ignored packaging output')
  const first = computeFrozenSourceScope(root)
  assert.match(first.manifest['scripts/release/package-web.mjs'], /^[0-9a-f]{64}$/u)
  assert.equal(first.manifest['release/Gugo-Setup.exe'], undefined)
  writeProjectFile(root, 'release/Gugo-Setup.exe', 'different packaging output')
  assert.equal(computeFrozenSourceScope(root).aggregateSha256, first.aggregateSha256)
  writeProjectFile(root, 'scripts/release/package-web.mjs', 'export const version = 2')
  assert.notEqual(computeFrozenSourceScope(root).aggregateSha256, first.aggregateSha256)
})

const receiptCli = fileURLToPath(new URL('../scripts/verify-frozen-release.mjs', import.meta.url))

function tempReceiptProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-current-receipt-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function writeProjectFile(root, relative, bytes) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
}

function tempGit(root, args) {
  const opts = ['-c', 'user.name=Gugo Test', '-c', 'user.email=gugo-test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=empty-gugo-fixture-hooks']
  const result = spawnSync('git', [...opts, ...args], {
    cwd: root, encoding: 'utf8', env: detachedGitTestEnv(),
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function detachedGitTestEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^GIT_/iu.test(key)) delete env[key]
  }
  return env
}

function receiptAt(root, head) {
  const { receipt } = makeValidBundle()
  const { manifest, fileCount, aggregateSha256 } = computeFrozenSourceScope(root)
  receipt.baseline.headCommit = head
  receipt.gates.find(gate => gate.name === 'verify:production-receipts').report.sourceCommit = head
  Object.assign(receipt.frozenSource, {
    fileCount, aggregateSha256Before: aggregateSha256, aggregateSha256After: aggregateSha256,
  })
  const directory = 'docs/review-evidence/fixture'
  writeProjectFile(root, directory + '/verification.json', JSON.stringify(receipt))
  writeProjectFile(root, directory + '/frozen-source.json', JSON.stringify(manifest))
  return directory
}

function runReceiptCheck(root, ...args) {
  const result = spawnSync(process.execPath, [receiptCli, ...args], {
    cwd: root, encoding: 'utf8', env: detachedGitTestEnv(),
  })
  assert.ifError(result.error)
  return result
}

test('receipt generation rejects dirty checkouts before running gates or writing evidence', (t) => {
  const root = tempReceiptProject(t)
  tempGit(root, ['init', '--quiet'])
  writeProjectFile(root, 'server/index.js', 'export const a = 1')
  tempGit(root, ['add', '--', 'server/index.js'])
  tempGit(root, ['commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture'])
  tempGit(root, ['config', 'status.showUntrackedFiles', 'no'])
  writeProjectFile(root, 'pending.txt', 'pending')
  const result = runReceiptCheck(root, '--run', '--repeat', '--out-dir', 'receipts')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /clean working tree/u)
  assert.equal(fs.existsSync(path.join(root, 'receipts')), false)
  assert.equal(runReceiptCheck(root, '--run', '--check-current').status, 2)
  assert.equal(runReceiptCheck(root, '--run', '--out-dir').status, 2)
})

test('historical receipt stays valid while current check binds both release bytes and actual checkout HEAD', (t) => {
  const root = tempReceiptProject(t)
  const releaseSource = 'scripts/release/package-web.mjs'
  const original = 'export const version = 1'
  writeProjectFile(root, releaseSource, original)
  tempGit(root, ['init', '--quiet'])
  tempGit(root, ['add', '--', releaseSource])
  tempGit(root, ['commit', '--quiet', '--no-gpg-sign', '-m', 'Synthetic receipt source'])
  const head = tempGit(root, ['rev-parse', 'HEAD'])
  const bundle = receiptAt(root, head)

  const strict = runReceiptCheck(root, '--check-current')
  assert.equal(strict.status, 0, strict.stderr)
  assert.match(strict.stdout, /current source verified.*Git HEAD/u)
  assert.equal(runReceiptCheck(root, '--verify', bundle, '--strict-head').status, 0)

  writeProjectFile(root, releaseSource, 'export const version = 2')
  const history = runReceiptCheck(root, '--check-latest')
  assert.equal(history.status, 0, history.stderr)
  assert.match(history.stdout, /historical receipt.*current source not checked/u)
  const changed = runReceiptCheck(root, '--check-latest', '--strict-head')
  assert.equal(changed.status, 1)
  assert.match(changed.stderr, /drifted from frozen receipt/u)

  writeProjectFile(root, releaseSource, original)
  receiptAt(root, 'c'.repeat(40))
  const wrongCommit = runReceiptCheck(root, '--check-current')
  assert.equal(wrongCommit.status, 1)
  assert.match(wrongCommit.stderr, /Git HEAD .* does not match receipt commit/u)
  assert.equal(runReceiptCheck(root, '--verify', bundle).status, 0, 'viewing the historical bundle remains supported')
})

test('a historical receipt can be verified outside Git, but current source cannot', (t) => {
  const root = tempReceiptProject(t)
  writeProjectFile(root, 'server/index.js', 'export const a = 1')
  const bundle = receiptAt(root, 'd'.repeat(40))
  const history = runReceiptCheck(root, '--verify', bundle)
  assert.equal(history.status, 0, history.stderr)
  assert.match(history.stdout, /historical receipt.*current source not checked/u)
  const checked = runReceiptCheck(root, '--check-current')
  assert.equal(checked.status, 1)
  assert.match(checked.stderr, /Could not verify Git HEAD/u)
})

test('source-only receipt check binds the frozen scope while allowing docs-only follow-up commits', (t) => {
  const root = tempReceiptProject(t)
  const releaseSource = 'scripts/release/package-web.mjs'
  writeProjectFile(root, releaseSource, 'export const version = 1')
  tempGit(root, ['init', '--quiet'])
  tempGit(root, ['add', '--', releaseSource])
  tempGit(root, ['commit', '--quiet', '--no-gpg-sign', '-m', 'Synthetic receipt source'])
  const head = tempGit(root, ['rev-parse', 'HEAD'])
  receiptAt(root, head)

  // The commit that records the receipt (or any docs-only follow-up) changes
  // HEAD but not the frozen source scope. `--check-source` must accept it while
  // `--check-current` still insists on the exact release commit.
  writeProjectFile(root, 'docs/release-note.md', '# receipt recorded after the source commit\n')
  tempGit(root, ['add', '--', 'docs/release-note.md'])
  tempGit(root, ['commit', '--quiet', '--no-gpg-sign', '-m', 'Docs-only follow-up'])
  const docsOnly = runReceiptCheck(root, '--check-source')
  assert.equal(docsOnly.status, 0, docsOnly.stderr)
  assert.match(docsOnly.stdout, /current frozen source digest verified \(non-frozen HEAD changes allowed\)/u)
  const exact = runReceiptCheck(root, '--check-current')
  assert.equal(exact.status, 1)
  assert.match(exact.stderr, /Git HEAD .* does not match receipt commit/u)

  writeProjectFile(root, releaseSource, 'export const version = 2')
  const drifted = runReceiptCheck(root, '--check-source')
  assert.equal(drifted.status, 1)
  assert.match(drifted.stderr, /drifted from frozen receipt/u)
})
