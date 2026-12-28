#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export const RECEIPT_SCHEMA_VERSION = 3
export const DEFAULT_MAX_AGE_DAYS = 30

export const SCOPED_DIRS = Object.freeze([
  'server', 'src', 'shared', 'scripts', 'evals', 'benchmarks',
  'tests', 'types', 'bin', 'desktop', 'sdk', 'extensions',
  '.github/workflows', '.githooks',
])

export const SCOPED_ROOT_FILES = Object.freeze([
  '.nvmrc', 'package.json', 'package-lock.json', 'vite.config.js',
  'eslint.config.js', 'tsconfig.contracts.json', 'tsconfig.protocol-pilot.json',
  'tsconfig.type-ratchet.json',
])

const PREVIEW_GATE = 'verify:production-receipts'
export const REQUIRED_GATE_NAMES = Object.freeze(buildGateSpecs(1).map(gate => gate.name))

// The generated top-level release/ is outside SCOPED_DIRS. The nested
// scripts/release/ contains signing, packaging and publication source.
const IGNORED_SEGMENTS = new Set([
  '__pycache__', 'node_modules', '.git', 'dist', 'output', 'server-data',
])

function walkScopedFiles(root, dirRel, acc) {
  const fullDir = path.join(root, dirRel)
  if (!fs.existsSync(fullDir)) return
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (IGNORED_SEGMENTS.has(entry.name)) continue
    const rel = path.posix.join(dirRel.replaceAll('\\', '/'), entry.name)
    if (entry.isDirectory()) walkScopedFiles(root, rel, acc)
    else if (entry.isFile()) acc.push(rel)
  }
}

export function computeManifestAggregateSha256(manifest) {
  const agg = crypto.createHash('sha256')
  for (const rel of Object.keys(manifest).sort()) {
    agg.update(`${rel}\0${manifest[rel]}\n`)
  }
  return agg.digest('hex')
}

export function computeFrozenSourceScope(root = process.cwd()) {
  const files = []
  for (const rel of SCOPED_ROOT_FILES) {
    if (fs.existsSync(path.join(root, rel))) files.push(rel)
  }
  for (const dir of SCOPED_DIRS) walkScopedFiles(root, dir, files)
  files.sort()
  const manifest = {}
  for (const rel of files) {
    const data = fs.readFileSync(path.join(root, rel))
    manifest[rel] = crypto.createHash('sha256').update(data).digest('hex')
  }
  return {
    fileCount: files.length,
    manifest,
    aggregateSha256: computeManifestAggregateSha256(manifest),
  }
}

function parseTapCounts(text) {
  let pass = 0
  let fail = 0
  for (const match of text.matchAll(/^# pass (\d+)$/gm)) pass += Number(match[1])
  for (const match of text.matchAll(/^# fail (\d+)$/gm)) fail += Number(match[1])
  return { pass, fail }
}

function buildGateSpecs(testConcurrency) {
  return [
    { name: 'lint', npmArgs: ['run', 'lint'] },
    { name: 'audit:functions', npmArgs: ['run', 'audit:functions', '--', '--check'] },
    { name: 'audit:prod', npmArgs: ['run', 'audit:prod'] },
    { name: 'licenses', npmArgs: ['run', 'licenses'] },
    { name: 'deps:check', npmArgs: ['run', 'deps:check'] },
    { name: 'typecheck', npmArgs: ['run', 'typecheck'] },
    { name: 'debt:check', npmArgs: ['run', 'debt:check'], parseTap: true },
    { name: 'i18n:keys', npmArgs: ['run', 'i18n:keys'] },
    { name: 'i18n:check', npmArgs: ['run', 'i18n:check'], parseTap: true },
    { name: 'desktop:check', npmArgs: ['run', 'desktop:check'], parseTap: true },
    { name: 'benchmark:checkpoint', npmArgs: ['run', 'benchmark:checkpoint'] },
    { name: 'benchmark:search', npmArgs: ['run', 'benchmark:search'] },
    { name: 'eval:docs', npmArgs: ['run', 'eval:docs'] },
    { name: 'eval:offline', npmArgs: ['run', 'eval:offline'], env: { TEST_CONCURRENCY: '1' }, parseTap: true },
    { name: 'build', npmArgs: ['run', 'build'] },
    { name: PREVIEW_GATE, npmArgs: ['run', PREVIEW_GATE] },
    {
      name: 'full-test-suite',
      npmArgs: ['test'],
      env: { TEST_CONCURRENCY: String(testConcurrency) },
      parseTap: true,
    },
  ]
}

function validateProductionPreview(report, headCommit, distIndexSha256) {
  if (!report || report.sourceCommit !== headCommit || report.sourceDirty !== false) {
    return 'preview requires a clean checkout of the receipt commit'
  }
  if (typeof distIndexSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(distIndexSha256) ||
      report.distIndexSha256 !== distIndexSha256) {
    return 'preview build digest mismatch'
  }
  if (typeof report.browserVersion !== 'string' || !report.browserVersion.trim() ||
      report.workerExit !== 0 || report.fatal ||
      !Array.isArray(report.blocked) || report.blocked.length ||
      !Array.isArray(report.pageErrors) || report.pageErrors.length) {
    return 'preview browser, network or worker evidence invalid'
  }
  const checks = report.checks
  if (!Array.isArray(checks) || checks.length !== 9 ||
      checks.some(check => typeof check?.name !== 'string' || !check.name.trim() ||
        check.pass !== true || !check.evidence || typeof check.evidence !== 'object' ||
        Array.isArray(check.evidence) || !Object.keys(check.evidence).length) ||
      new Set(checks.map(check => check.name)).size !== checks.length) {
    return 'preview requires nine distinct passing checks with evidence'
  }
  return null
}

export function capturePreview(output, headCommit, distIndexSha256) {
  const reportPath = /^REPORT (.+)$/mu.exec(output)?.[1]
  if (!reportPath || !path.isAbsolute(reportPath) || path.basename(reportPath) !== 'report.json') {
    throw new Error('missing production preview REPORT')
  }
  const { value: report, error } = readBundleJson(path.dirname(reportPath), 'report.json')
  if (error) throw new Error(error)
  const problem = validateProductionPreview(report, headCommit, distIndexSha256)
  if (problem) throw new Error(problem)
  // Keep the nine observations without the temporary home, port or request log.
  const { sourceCommit, sourceDirty, browserVersion, checks, blocked, pageErrors, workerExit } = report
  return { sourceCommit, sourceDirty, distIndexSha256, browserVersion, checks, blocked, pageErrors, workerExit }
}

function runGateCommand(root, gate, headCommit, buildDigest) {
  const started = Date.now()
  const isWin = process.platform === 'win32'
  const cmd = isWin ? 'cmd.exe' : 'npm'
  const args = isWin ? ['/d', '/s', '/c', `npm ${gate.npmArgs.join(' ')}`] : gate.npmArgs
  const res = spawnSync(cmd, args, {
    cwd: root,
    env: { ...process.env, ...(gate.env || {}) },
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  const durationMs = Date.now() - started
  const output = `${res.stdout || ''}\n${res.stderr || ''}`
  const exitCode = res.status ?? 1
  const entry = { name: gate.name, command: `npm ${gate.npmArgs.join(' ')}`, exitCode, durationMs }
  if (exitCode === 0 && (gate.name === 'build' || gate.name === PREVIEW_GATE)) {
    try {
      if (gate.name === 'build') {
        entry.distIndexSha256 = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'dist/index.html'))).digest('hex')
      } else {
        entry.report = capturePreview(res.stdout, headCommit, buildDigest)
        entry.summary = `${entry.report.checks.length}/9 (browser ${entry.report.browserVersion})`
      }
    } catch (error) {
      entry.exitCode = 1
      entry.evidenceError = error.message
      console.error(`[verify-frozen] ${gate.name}: ${error.message}`)
    }
  }
  if (gate.parseTap) {
    const counts = parseTapCounts(output)
    entry.pass = counts.pass
    entry.fail = counts.fail
  }
  if (gate.name === 'full-test-suite' || gate.name === 'full-test-suite-repeat') {
    const m = output.match(/\[run-tests\] final result: (?:PASS|FAIL) \((\d+) test file\(s\)\)/u)
    if (m) entry.testFiles = Number(m[1])
    entry.nativeCrashRetriesObserved = (output.match(/status=native-crash/gu) || []).length
  }
  if (gate.name === 'eval:offline') entry.testFiles = 1
  if (gate.name === 'audit:functions') {
    const m = output.match(/complex violations \(density >= 8%\):\s*(\d+)/u)
    if (m) entry.complexViolations = Number(m[1])
  }
  if (gate.name === 'eval:docs') {
    const m = output.match(/(\d+\/\d+\s*\([^)]+\))/u)
    if (m) entry.summary = m[1]
  }
  console.log(`[verify-frozen] ${gate.name}: exit=${entry.exitCode} durationMs=${durationMs}${entry.pass != null ? ` pass=${entry.pass} fail=${entry.fail}` : ''}`)
  if (entry.exitCode !== 0) {
    console.error(`[verify-frozen] FAILED ${gate.name}:\n${output.slice(-2500)}`)
  }
  return entry
}

function buildCiJobParity(platform, testConcurrency) {
  return {
    'test (windows-latest, Node 22)': platform === 'win32' && testConcurrency === 1
      ? { status: 'verified_local', note: 'Executed locally with CI-matched TEST_CONCURRENCY=1 on Node 22.' }
      : { status: 'remote_ci_required', note: 'Requires Windows Node 22 runner with TEST_CONCURRENCY=1.' },
    'test (ubuntu-latest, Node 22)': platform === 'linux'
      ? { status: 'verified_local', note: 'Executed locally on Linux Node 22.' }
      : { status: 'remote_ci_required', note: 'Cross-platform Ubuntu CI has not run locally on win32.' },
    'node-runtime-compatibility (20.19.x, 24.x)': {
      status: 'remote_ci_required',
      note: 'Multi-major Node 20/24 compatibility matrix runs in GitHub Actions CI.',
    },
    'coverage (ubuntu-latest)': platform === 'linux'
      ? { status: 'remote_ci_required', note: 'Run `npm run test:coverage` to verify lines/functions/branches floors.' }
      : { status: 'remote_ci_required', note: 'Windows CreateProcess 32 KiB argv limit prevents single-process whole-suite coverage (scripts/run-tests.js).' },
    'dependency-audit': {
      status: 'verified_local',
      note: 'Covered locally by audit:prod + licenses.',
    },
    'secret-scan': {
      status: 'remote_ci_required',
      note: 'Full git history Gitleaks scan runs in GitHub Actions CI.',
    },
    docker: {
      status: 'remote_ci_required',
      note: 'Docker Compose validation and image build run in GitHub Actions CI.',
    },
  }
}

export function validateVerificationReceipt(receipt, manifest, {
  nowMs = Date.now(),
  maxAgeDays = DEFAULT_MAX_AGE_DAYS,
  liveScope = null,
  liveHead = null,
} = {}) {
  const errors = []
  if (!receipt || typeof receipt !== 'object') return { ok: false, errors: ['receipt must be an object'] }
  const historicalV2 = receipt.schemaVersion === 2 && liveScope === null && liveHead === null
  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION && !historicalV2) {
    errors.push(`schemaVersion must be ${RECEIPT_SCHEMA_VERSION} (got ${receipt.schemaVersion})`)
  }
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) errors.push('maxAgeDays must be finite and non-negative')
  const generatedMs = Date.parse(String(receipt.generatedAt || ''))
  if (!Number.isFinite(generatedMs)) {
    errors.push('generatedAt must be a valid ISO-8601 timestamp')
  } else if (generatedMs > nowMs) {
    errors.push('generatedAt must not be in the future')
  } else if (maxAgeDays > 0 && nowMs - generatedMs > maxAgeDays * 86_400_000) {
    errors.push(`receipt is stale (older than ${maxAgeDays} days)`)
  }
  const rt = receipt.runtime || {}
  for (const field of ['nodeVersion', 'nodeExecPath', 'platform', 'osRelease', 'cpuModel']) {
    if (!rt[field] || typeof rt[field] !== 'string') errors.push(`runtime.${field} is required`)
  }
  if (!Number.isInteger(rt.cpuCount) || rt.cpuCount < 1) errors.push('runtime.cpuCount must be a positive integer')
  if (!Number.isFinite(rt.totalMemGb) || rt.totalMemGb <= 0) errors.push('runtime.totalMemGb must be positive')
  if (rt.nvmrcAligned !== true) errors.push('runtime.nvmrcAligned must be true')

  const base = receipt.baseline || {}
  if (!/^[0-9a-f]{40}$/u.test(String(base.headCommit || ''))) errors.push('baseline.headCommit must be a 40-char git SHA')
  if (base.codeCommitted !== true) errors.push('baseline.codeCommitted must be true')
  if (base.uncommittedEntriesAtVerification !== 0) errors.push('baseline.uncommittedEntriesAtVerification must be 0')
  if (liveHead !== null && liveHead !== base.headCommit) {
    errors.push('Git HEAD ' + liveHead + ' does not match receipt commit ' + String(base.headCommit || '(missing)'))
  }

  const execCfg = receipt.executionConfig || {}
  if (!Number.isInteger(execCfg.testConcurrency) || execCfg.testConcurrency < 1) {
    errors.push('executionConfig.testConcurrency must be a positive integer')
  } else if (rt.platform === 'win32' && execCfg.testConcurrency !== 1) {
    errors.push('executionConfig.testConcurrency must be 1 on win32 for CI parity')
  }
  if (!Number.isInteger(execCfg.windowsDefaultBatchSize) || execCfg.windowsDefaultBatchSize < 1) {
    errors.push('executionConfig.windowsDefaultBatchSize must be a positive integer')
  }
  if (execCfg.perBatchIsolatedTempRoots !== true) errors.push('executionConfig.perBatchIsolatedTempRoots must be true')

  const fsInfo = receipt.frozenSource || {}
  if (fsInfo.hashesUnchanged !== true) errors.push('frozenSource.hashesUnchanged must be true')
  if (!Array.isArray(fsInfo.changedDuringRun) || fsInfo.changedDuringRun.length !== 0) {
    errors.push('frozenSource.changedDuringRun must be empty')
  }
  if (!fsInfo.aggregateSha256Before || fsInfo.aggregateSha256Before !== fsInfo.aggregateSha256After) {
    errors.push('frozenSource aggregateSha256Before and aggregateSha256After must match')
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errors.push('frozen-source.json manifest must be a valid object')
  } else {
    const keys = Object.keys(manifest)
    if (keys.length !== fsInfo.fileCount) {
      errors.push(`frozenSource.fileCount (${fsInfo.fileCount}) does not match manifest entries (${keys.length})`)
    }
    const recomputed = computeManifestAggregateSha256(manifest)
    if (recomputed !== fsInfo.aggregateSha256Before) {
      errors.push(`manifest SHA-256 mismatch: expected ${fsInfo.aggregateSha256Before}, got ${recomputed}`)
    }
  }

  if (liveScope && liveScope.aggregateSha256 !== fsInfo.aggregateSha256After) {
    errors.push(`live workspace SHA-256 (${liveScope.aggregateSha256}) drifted from frozen receipt (${fsInfo.aggregateSha256After})`)
  }

  if (receipt.allGatesPassed !== true) errors.push('allGatesPassed must be true')
  const gates = Array.isArray(receipt.gates) ? receipt.gates : []
  const seen = new Set()
  for (const gate of gates) {
    const name = gate?.name
    if (typeof name !== 'string' || !name.trim()) {
      errors.push('gate name is required')
      continue
    }
    if (seen.has(name)) errors.push(`duplicate gate: ${name}`)
    seen.add(name)
    if (gate.exitCode !== 0) errors.push(`gate ${name} failed with exitCode=${gate.exitCode}`)
    if (!Number.isFinite(gate.durationMs) || gate.durationMs < 0) errors.push(`gate ${name} missing valid durationMs`)
    if (name === 'full-test-suite' || name === 'full-test-suite-repeat') {
      if (!Number.isInteger(gate.testFiles) || gate.testFiles < 1 || !Number.isInteger(gate.pass) || gate.pass < 1 || gate.fail !== 0) {
        errors.push(`${name} gate must report positive testFiles/pass and fail === 0`)
      }
    } else if (gate.fail !== undefined && gate.fail !== 0) {
      errors.push(`gate ${name} reported fail=${gate.fail}`)
    }
  }
  for (const required of REQUIRED_GATE_NAMES) {
    if (historicalV2 && required === PREVIEW_GATE) continue
    if (!seen.has(required)) errors.push(`missing required gate: ${required}`)
  }
  if (seen.has(PREVIEW_GATE)) {
    const build = gates.find(gate => gate?.name === 'build')
    const preview = gates.find(gate => gate?.name === PREVIEW_GATE)
    const problem = validateProductionPreview(preview.report, base.headCommit, build?.distIndexSha256)
    if (problem) errors.push(problem)
  }
  const hasRepeat = seen.has('full-test-suite-repeat')
  if (execCfg.consecutiveFullRuns === 2 && !hasRepeat) {
    errors.push('missing required gate: full-test-suite-repeat')
  } else if (execCfg.consecutiveFullRuns !== (hasRepeat ? 2 : 1)) {
    errors.push('executionConfig.consecutiveFullRuns must match the full suite gates')
  }
  if (!receipt.ciJobParity || typeof receipt.ciJobParity !== 'object') {
    errors.push('ciJobParity report is required')
  }
  return { ok: errors.length === 0, errors }
}

function checkoutGit(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)))
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function currentCheckoutHead(root) {
  const key = value => {
    const resolved = fs.realpathSync.native(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const top = checkoutGit(root, ['rev-parse', '--show-toplevel'])
  if (key(top) !== key(root)) throw new Error('not at repository root')
  const head = checkoutGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (!/^[0-9a-f]{40}$/u.test(head)) throw new Error('invalid commit identity')
  return head
}

function currentCheckoutSource(root) {
  try {
    const liveHead = currentCheckoutHead(root)
    const liveScope = computeFrozenSourceScope(root)
    if (currentCheckoutHead(root) !== liveHead) return { error: 'Git HEAD changed during current-source verification' }
    return { liveHead, liveScope }
  } catch {
    return { error: 'Could not verify Git HEAD and scope at the current checkout root' }
  }
}

function readBundleJson(dir, name) {
  const file = path.join(dir, name)
  try {
    if (!fs.lstatSync(file).isFile()) return { error: `expected a regular file: ${file}` }
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (error) {
    if (error.code === 'ENOENT') return { error: `missing ${file}` }
    if (error instanceof SyntaxError) return { error: `invalid JSON in ${file}` }
    return { error: `cannot read ${file}: ${error.code || error.message}` }
  }
}

export function verifyReceiptDirectory(dirPath, {
  root = process.cwd(),
  maxAgeDays = DEFAULT_MAX_AGE_DAYS,
  strictHead = false,
  sourceOnly = false,
  nowMs = Date.now(),
} = {}) {
  const { value: receipt, error: receiptError } = readBundleJson(dirPath, 'verification.json')
  if (receiptError) return { ok: false, errors: [receiptError] }
  const name = receipt?.frozenSource?.manifest ?? 'frozen-source.json'
  if (typeof name !== 'string' || !name || /[/\\:\0]/u.test(name) || name === '.' || name === '..') {
    return { ok: false, errors: ['frozenSource.manifest must name a file in the receipt directory'] }
  }
  const { value: manifest, error: manifestError } = readBundleJson(dirPath, name)
  if (manifestError) return { ok: false, errors: [manifestError] }
  // `strictHead` binds the exact commit recorded in the receipt.
  // `sourceOnly` binds only the frozen source digest, so docs-only or other
  // non-frozen follow-up commits (for example the commit that adds the
  // receipt itself) remain verifiable without weakening the source claim.
  const current = strictHead || sourceOnly ? currentCheckoutSource(root) : {}
  if (current.error) return { ok: false, errors: [current.error] }
  return validateVerificationReceipt(receipt, manifest, {
    nowMs,
    maxAgeDays,
    liveScope: current.liveScope ?? null,
    liveHead: strictHead ? current.liveHead : null,
  })
}

export function inspectEvidenceInventory(root = process.cwd()) {
  const base = path.join(root, 'docs', 'review-evidence')
  const v3Receipts = []
  const v2Receipts = []
  const legacyV1Receipts = []
  const unreceiptedLegacyDirs = []
  if (!fs.existsSync(base)) {
    return { v3Receipts, v2Receipts, legacyV1Receipts, unreceiptedLegacyDirs }
  }
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = path.join(base, entry.name)
    const file = path.join(dir, 'verification.json')
    if (!fs.existsSync(file)) {
      unreceiptedLegacyDirs.push({ dir, name: entry.name })
      continue
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed?.schemaVersion === RECEIPT_SCHEMA_VERSION) {
        v3Receipts.push({ dir, name: entry.name, generatedAt: String(parsed.generatedAt || '') })
      } else if (parsed?.schemaVersion === 2) {
        v2Receipts.push({ dir, name: entry.name, generatedAt: String(parsed.generatedAt || '') })
      } else {
        legacyV1Receipts.push({ dir, name: entry.name, schemaVersion: parsed?.schemaVersion ?? 1 })
      }
    } catch {
      v3Receipts.push({ dir, name: entry.name, generatedAt: '' })
    }
  }
  v3Receipts.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))
  v2Receipts.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))
  legacyV1Receipts.sort((a, b) => a.name.localeCompare(b.name))
  unreceiptedLegacyDirs.sort((a, b) => a.name.localeCompare(b.name))
  return { v3Receipts, v2Receipts, legacyV1Receipts, unreceiptedLegacyDirs }
}

export function findLatestV2ReceiptDirs(root = process.cwd()) {
  return inspectEvidenceInventory(root).v2Receipts
}

function writeReceiptBundle({ outDir, verification, manifest }) {
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'frozen-source.json'), JSON.stringify(manifest, null, 2) + '\n')
  fs.writeFileSync(path.join(outDir, 'verification.json'), JSON.stringify(verification, null, 2) + '\n')
  const gateRows = verification.gates.map((r) => {
    const note = r.pass != null
      ? `${r.pass} pass / ${r.fail} fail${r.testFiles ? ` (${r.testFiles} files)` : ''}`
      : r.summary || (r.complexViolations != null ? `${r.complexViolations} complex violations` : 'ok')
    return `| \`${r.name}\` | \`${r.command}\` | ${r.exitCode === 0 ? 'PASS' : `FAIL (${r.exitCode})`} | ${(r.durationMs / 1000).toFixed(1)}s | ${note} |`
  }).join('\n')
  const ciRows = Object.entries(verification.ciJobParity)
    .map(([job, info]) => `| \`${job}\` | \`${info.status}\` | ${info.note} |`)
    .join('\n')
  const readme = `# Frozen ${REQUIRED_GATE_NAMES.length}-Gate Verification Receipt (${path.basename(outDir)})

- **Schema Version**: \`${verification.schemaVersion}\` (generated by \`scripts/verify-frozen-release.mjs\`)
- **Branch / Commit**: \`${verification.baseline.branch}\` @ \`${verification.baseline.headCommit}\` (push state: ${verification.baseline.pushed === true ? 'pushed' : verification.baseline.pushed === false ? 'not pushed' : 'not verified'}, clean tree: \`${verification.baseline.codeCommitted}\`)
- **Runtime**: Node \`${verification.runtime.nodeVersion}\` (ABI \`${verification.runtime.nodeModuleAbi}\`, \`${verification.runtime.nodeExecPath}\`, \`.nvmrc = ${verification.runtime.nvmrcPin}\`)
- **Host / Config**: \`${verification.runtime.platform}\` (${verification.runtime.osRelease}), ${verification.runtime.cpuCount} CPUs (${verification.runtime.cpuModel}), ${verification.runtime.totalMemGb} GiB RAM, \`TEST_CONCURRENCY=${verification.executionConfig.testConcurrency}\`, batch size \`${verification.executionConfig.windowsDefaultBatchSize}\`, isolated concurrency \`${verification.executionConfig.windowsIsolatedConcurrencyDefault}\`
- **Frozen Source**: \`${verification.frozenSource.fileCount}\` files · SHA-256 \`${verification.frozenSource.aggregateSha256Before}\` · \`hashesUnchanged: ${verification.frozenSource.hashesUnchanged}\`
- **Overall Result**: **${verification.allGatesPassed ? 'ALL GATES PASS' : 'FAILED'}**

## Verify Locally

\`\`\`bash
# Verify the stored historical receipt only (no current-source claim).
npm run verify:receipt:check

# Require the current frozen source scope to match the latest receipt
# (docs-only or other non-frozen commits after the receipt are allowed).
npm run verify:receipt:source

# Require the checkout to be the exact commit recorded by the receipt.
node scripts/verify-frozen-release.mjs --check-current
\`\`\`

## Gate Results

| Gate | Command | Status | Duration | Notes |
|---|---|---|---:|---|
${gateRows}

## CI Workflow Parity (Honest Scope)

| CI Job (\`.github/workflows/ci.yml\`) | Status | Notes |
|---|---|---|
${ciRows}
`
  fs.writeFileSync(path.join(outDir, 'README.md'), readme)
}

function runFrozenVerification(root, { 'out-dir': output, repeat }) {
  const dateTag = new Date().toISOString().slice(0, 10)
  const outDir = output
    ? path.resolve(root, output)
    : path.join(root, 'docs', 'review-evidence', `remediation-${dateTag}`)
  const defaultConc = process.platform === 'win32' ? 1 : Math.max(1, Math.min(4, os.availableParallelism()))
  const envConc = Number(process.env.TEST_CONCURRENCY)
  const testConcurrency = Number.isInteger(envConc) && envConc > 0 ? envConc : defaultConc

  const headCommit = currentCheckoutHead(root)
  const branch = checkoutGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const dirty = checkoutGit(root, ['status', '--porcelain', '--untracked-files=normal'])
    .split(/\r?\n/u).filter(Boolean)
  if (dirty.length) {
    console.error(`[verify-frozen] A clean working tree is required before running gates (${dirty.length} pending entries).`)
    return 1
  }
  const nvmrcPin = fs.readFileSync(path.join(root, '.nvmrc'), 'utf8').trim()
  const before = computeFrozenSourceScope(root)
  console.log(`[verify-frozen] head=${headCommit} files=${before.fileCount} sha256=${before.aggregateSha256} TEST_CONCURRENCY=${testConcurrency}`)

  const specs = buildGateSpecs(testConcurrency)
  if (repeat) {
    specs.push({
      name: 'full-test-suite-repeat',
      npmArgs: ['test'],
      env: { TEST_CONCURRENCY: String(testConcurrency) },
      parseTap: true,
    })
  }
  const results = []
  let buildDigest
  for (const gate of specs) {
    const result = runGateCommand(root, gate, headCommit, buildDigest)
    if (gate.name === 'build') buildDigest = result.distIndexSha256
    results.push(result)
  }
  const after = computeFrozenSourceScope(root)
  const changedDuringRun = [...new Set([...Object.keys(before.manifest), ...Object.keys(after.manifest)])]
    .filter((key) => before.manifest[key] !== after.manifest[key])
  const hashesUnchanged = before.aggregateSha256 === after.aggregateSha256 && changedDuringRun.length === 0
  const allPassed = results.every((r) => r.exitCode === 0) && hashesUnchanged

  const full = results.find((r) => r.name === 'full-test-suite')
  const fullRepeat = results.find((r) => r.name === 'full-test-suite-repeat') || null
  const offline = results.find((r) => r.name === 'eval:offline')
  const debt = results.find((r) => r.name === 'debt:check')
  const docs = results.find((r) => r.name === 'eval:docs')
  const func = results.find((r) => r.name === 'audit:functions')
  const cpus = os.cpus()

  const verification = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: `${path.basename(outDir)}-frozen-snapshot`,
    generatedAt: new Date().toISOString(),
    generatorScript: 'scripts/verify-frozen-release.mjs',
    runtime: {
      nodeVersion: process.version,
      nodeModuleAbi: Number(process.versions.modules),
      nodeExecPath: process.execPath,
      nvmrcPin,
      nvmrcAligned: process.version.startsWith(`v${nvmrcPin}.`),
      platform: process.platform,
      osRelease: os.release(),
      cpuModel: cpus[0]?.model?.trim() || 'unknown',
      cpuCount: os.availableParallelism(),
      totalMemGb: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
    },
    baseline: {
      branch,
      headCommit,
      codeCommitted: dirty.length === 0,
      uncommittedEntriesAtVerification: dirty.length,
      pushed: null,
    },
    executionConfig: {
      testConcurrency,
      windowsDefaultBatchSize: 50,
      perBatchIsolatedTempRoots: true,
      windowsIsolatedConcurrencyDefault: 1,
      consecutiveFullRuns: repeat ? 2 : 1,
      ciParityProfile: process.platform === 'win32' && testConcurrency === 1 ? 'windows-ci-serial' : 'local-default',
    },
    frozenSource: {
      manifest: 'frozen-source.json',
      fileCount: before.fileCount,
      aggregateSha256Before: before.aggregateSha256,
      aggregateSha256After: after.aggregateSha256,
      hashesUnchanged,
      changedDuringRun,
      scope: `${SCOPED_DIRS.join('/, ')}/ plus root ${SCOPED_ROOT_FILES.join(', ')}; excludes __pycache__, docs/, output/, dist/, server-data/, node_modules/, and generated root release/ (includes scripts/release/ source)`,
    },
    suites: {
      fullSerialAllTestFiles: {
        executedInThisReceipt: true,
        consecutiveFullRuns: repeat ? 2 : 1,
        testConcurrency,
        testFiles: full?.testFiles || null,
        passedTests: full?.pass || 0,
        failedTests: full?.fail || 0,
        exitCode: full?.exitCode ?? 1,
        durationMs: full?.durationMs || 0,
        nativeCrashRetriesObserved: full?.nativeCrashRetriesObserved || 0,
        ...(fullRepeat ? {
          repeatRun: {
            testFiles: fullRepeat.testFiles || null,
            passedTests: fullRepeat.pass || 0,
            failedTests: fullRepeat.fail || 0,
            exitCode: fullRepeat.exitCode ?? 1,
            durationMs: fullRepeat.durationMs || 0,
            nativeCrashRetriesObserved: fullRepeat.nativeCrashRetriesObserved || 0,
          },
        } : {}),
      },
      offline: {
        passedTests: offline?.pass || 0,
        failedTests: offline?.fail || 0,
        exitCode: offline?.exitCode ?? 1,
        durationMs: offline?.durationMs || 0,
        realProvider: false,
      },
      debtCheck: {
        passedTests: debt?.pass || 0,
        failedTests: debt?.fail || 0,
        exitCode: debt?.exitCode ?? 1,
      },
      evalDocs: {
        summary: docs?.summary || null,
        exitCode: docs?.exitCode ?? 1,
      },
    },
    auditFunctionsComplexViolations: func?.complexViolations ?? null,
    ciJobParity: buildCiJobParity(process.platform, testConcurrency),
    allGatesPassed: allPassed,
    gates: results,
  }

  writeReceiptBundle({ outDir, verification, manifest: before.manifest })
  const selfCheck = verifyReceiptDirectory(outDir, { root, strictHead: true })
  console.log(`[verify-frozen] wrote ${outDir}; allPassed=${allPassed} selfCheck=${selfCheck.ok}`)
  if (!selfCheck.ok) console.error('[verify-frozen] self-check errors:', selfCheck.errors)
  return allPassed && selfCheck.ok ? 0 : 1
}

function parseReceiptOptions(args) {
  const runOptions = {
    run: { type: 'boolean' },
    repeat: { type: 'boolean' },
    'out-dir': { type: 'string' },
  }
  const checkOptions = {
    verify: { type: 'string' },
    'check-latest': { type: 'boolean' },
    'check-current': { type: 'boolean' },
    'check-source': { type: 'boolean' },
    'strict-head': { type: 'boolean' },
    'max-age-days': { type: 'string' },
  }
  const options = args.includes('--run') ? runOptions : checkOptions
  const { values, tokens } = parseArgs({ args, options, tokens: true })
  const seen = new Set()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) throw new Error(`duplicate option --${token.name}`)
    if (token.value?.trim() === '') throw new Error(`empty value for --${token.name}`)
    seen.add(token.name)
  }
  if (values['max-age-days'] !== undefined && !/^\d+(?:\.\d+)?$/u.test(values['max-age-days'])) {
    throw new Error('--max-age-days requires a non-negative number')
  }
  return values
}

function main(argv) {
  const root = process.cwd()
  let options
  try {
    options = parseReceiptOptions(argv)
  } catch (error) {
    console.error(`[verify-receipt] ${error.message}`)
    return 2
  }
  if (options.run) return runFrozenVerification(root, options)
  const strictHead = Boolean(options['strict-head'] || options['check-current'])
  const sourceOnly = Boolean(options['check-source'])
  const scope = strictHead ? 'current source verified: Git HEAD and frozen source digest matched'
    : sourceOnly ? 'current frozen source digest verified (non-frozen HEAD changes allowed)'
      : 'historical receipt only: current source not checked'
  const maxAgeDays = Number(options['max-age-days'] ?? DEFAULT_MAX_AGE_DAYS)
  if (options.verify) {
    const target = path.resolve(root, options.verify)
    let dir = target
    try {
      if (!fs.statSync(target).isDirectory()) {
        if (path.basename(target) !== 'verification.json') {
          console.error(`[verify-receipt] FAIL ${target}: expected a receipt directory or verification.json`)
          return 1
        }
        dir = path.dirname(target)
      }
    } catch (error) {
      console.error(`[verify-receipt] FAIL ${target}: ${error.code || error.message}`)
      return 1
    }
    const res = verifyReceiptDirectory(dir, { root, maxAgeDays, strictHead, sourceOnly: sourceOnly && !strictHead })
    if (!res.ok) {
      console.error(`[verify-receipt] FAIL ${dir}:\n- ${res.errors.join('\n- ')}`)
      return 1
    }
    console.log(`[verify-receipt] PASS ${dir} (${scope})`)
    return 0
  }
  if (options['check-latest'] || options['check-current'] || sourceOnly) {
    const inventory = inspectEvidenceInventory(root)
    const found = inventory.v3Receipts.length ? inventory.v3Receipts : inventory.v2Receipts
    if (found.length === 0) {
      console.error('[verify-receipt] FAIL: no v2 or v3 verification.json found under docs/review-evidence/')
      return 1
    }
    const latest = found[0]
    const res = verifyReceiptDirectory(latest.dir, { root, maxAgeDays, strictHead, sourceOnly: sourceOnly && !strictHead })
    if (!res.ok) {
      console.error(`[verify-receipt] FAIL ${latest.name}:\n- ${res.errors.join('\n- ')}`)
      return 1
    }
    console.log(
      `[verify-receipt] PASS ${latest.name} (${scope}; generatedAt=${latest.generatedAt}, `
      + `inventory: v3=${inventory.v3Receipts.length}, v2=${inventory.v2Receipts.length}, legacyV1=${inventory.legacyV1Receipts.length}, unreceiptedLegacy=${inventory.unreceiptedLegacyDirs.length})`,
    )
    return 0
  }
  console.error('Usage: node scripts/verify-frozen-release.mjs [--run [--repeat] [--out-dir DIR] | --verify DIR [--strict-head] [--check-source] | --check-latest [--strict-head | --check-source] | --check-current | --check-source]')
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
