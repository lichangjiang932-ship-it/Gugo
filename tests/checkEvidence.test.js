import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkEvidenceFamily, checkEvidenceScopes, checkEvidenceVerdict,
  latestCheckEvidence, latestCheckEvidenceByScope,
} from '../server/services/checkEvidence.js'

function shell(command, result, cwd = '.', tool = 'bash_exec') {
  return { tool, arguments: { command, cwd }, succeeded: result?.ok === true, result }
}

const failed = { ok: false, exitCode: 1 }
const passed = { ok: true, exitCode: 0 }

test('typed check receipts outrank diagnostic text and distinguish an unrun check from a failure', () => {
  assert.equal(checkEvidenceVerdict(shell('npm test', { ...passed, passed: false })), 'failed')
  for (const numbers of [{ passed: 22, failed: 2 }, { summary: { total: 24, passed: 22, failed: 2 } }]) {
    assert.equal(checkEvidenceVerdict(shell('npm test', { ...passed, ...numbers })), 'failed')
  }
  assert.equal(checkEvidenceVerdict(shell('npm test', { ...passed, stdout: 'Before fix: 2 failed. After fix: 24 passed.' })), 'passed')
  for (const result of [
    { ok: false, passed: null, verificationVerdict: 'indeterminate' },
    { ok: false, code: 'APPROVAL_DENIED' },
    { ...failed, timedOut: true },
    { ...failed, signal: 'SIGTERM' },
    { ok: false, executed: false, code: 'PROJECT_CHECK_NOT_CONFIGURED' },
    { ok: false, exitCode: 0, code: 'EXPECTED_OUTPUT_VERIFICATION_FAILED' },
    { ...passed, summary: { total: 0, passed: 0 } },
    { ...passed, summary: { passed: 0, failed: 0, skipped: 12 } },
    { ...passed, passed: 0, failed: 0, skipped: 24 },
  ]) assert.equal(checkEvidenceVerdict(shell('npm test', result)), 'indeterminate', JSON.stringify(result))
  assert.equal(checkEvidenceVerdict({
    tool: 'run_test', succeeded: true, result: '{"ok":true,"stdout":"[truncated]',
    verificationResult: { ok: true, passed: false },
  }), 'failed')
  assert.equal(checkEvidenceVerdict({ succeeded: true, result: '2 tests failed' }), 'failed')
  assert.equal(checkEvidenceVerdict({ succeeded: false }), 'failed')
})

test('an incomplete legacy receipt does not prove success or failure without a structured verdict', () => {
  const entry = {
    tool: 'run_test', succeeded: true, result: '{"ok":true,"stdout":"tests failed earlier...[truncated]',
  }
  assert.equal(checkEvidenceVerdict(entry), 'indeterminate')
  assert.equal(checkEvidenceVerdict({ ...entry, succeeded: false }), 'indeterminate')
  assert.equal(checkEvidenceVerdict({ ...entry, verificationResult: { ok: true } }), 'indeterminate')
  assert.equal(checkEvidenceVerdict({ ...entry, verificationResult: { ok: true, exitCode: 0 } }), 'passed')
  assert.equal(checkEvidenceVerdict({ ...entry, verificationResult: { ok: true, passed: false } }), 'failed')
  assert.equal(checkEvidenceVerdict({
    ...entry, verificationResult: { ok: false, cancelled: true, passed: false },
  }), 'indeterminate')
  assert.equal(checkEvidenceVerdict({ succeeded: true, result: 'Complete legacy success log' }), 'passed')
})

test('a passing narrow run, another manager, or another cwd cannot clear a suite failure', () => {
  const entries = [
    shell('npm test', failed),
    shell('node --test tests/one.test.js', passed),
    shell('npm test -- tests/one.test.js', passed),
    shell('pnpm test', passed),
    shell('npm test', passed, 'packages/web'),
  ]
  assert.equal(latestCheckEvidence(entries).get('test').verificationVerdict, 'failed')
  assert.equal(latestCheckEvidenceByScope(entries).size, 5)
  assert.equal(latestCheckEvidenceByScope(entries).size, latestCheckEvidenceByScope([...entries, shell('npm run test', passed)]).size)
  assert.equal(latestCheckEvidence([...entries, shell('npm run test', passed)]).get('test').verificationVerdict, 'passed')
})

test('run_project_check scopes actual manager, and an explicit targeted failure stays independent', () => {
  const configured = {
    tool: 'run_project_check', arguments: '{"check":"test"}', succeeded: true,
    result: '{"ok":true,"stdout":"[truncated]',
    verificationResult: { ...passed, command: 'pnpm run test', check: 'test' },
  }
  assert.equal(checkEvidenceScopes(configured)[0].verifierFamily, 'package-script:pnpm:test')
  assert.equal(latestCheckEvidence([shell('npm test', failed), configured]).get('test').verificationVerdict, 'failed')
  assert.equal(latestCheckEvidence([shell('pnpm test', failed), configured]).get('test').verificationVerdict, 'passed')
  const independent = [shell('node --test tests/one.test.js', failed), shell('node --test tests/two.test.js', passed)]
  assert.equal(latestCheckEvidence(independent).get('test').verificationVerdict, 'failed')
  assert.equal(latestCheckEvidence([...independent, shell('node --test tests/one.test.js', passed)]).get('test').verificationVerdict, 'passed')
})

test('only actual verifier commands count, and an unsuccessful chain does not attribute an outcome to each segment', () => {
  for (const command of ['echo npm test', 'npm test || echo done', 'set SKIP_RENDER=1&& node _node_verify.js', 'npm test && node unrelated.js']) {
    assert.equal(checkEvidenceFamily(shell(command, passed)), null, command)
  }
  const chain = 'npm test && npm run lint'
  assert.deepEqual([...latestCheckEvidence([shell(chain, failed)]).entries()].map(([kind, evidence]) =>
    [kind, evidence.verificationVerdict, evidence.succeeded]), [['test', 'indeterminate', undefined], ['lint', 'indeterminate', undefined]])
  assert.deepEqual([...latestCheckEvidence([shell(chain, passed)]).values()].map(evidence => evidence.verificationVerdict),
    ['passed', 'passed'])
})

test('a Docker check in a different runtime never replaces a host or another container check', () => {
  const docker = container => ({
    tool: 'docker_exec',
    arguments: { container, workdir: '/repo', command: ['npm', 'test'] },
    succeeded: true,
    result: passed,
  })
  const hostFailure = shell('npm test', failed)
  const dockerFailure = { ...docker('a'), succeeded: false, result: failed }
  assert.equal(latestCheckEvidence([hostFailure, docker('a')]).get('test').verificationVerdict, 'failed')
  assert.equal(latestCheckEvidence([dockerFailure, docker('b')]).get('test').verificationVerdict, 'failed')
  assert.equal(latestCheckEvidence([dockerFailure, docker('a')]).get('test').verificationVerdict, 'passed')
})
