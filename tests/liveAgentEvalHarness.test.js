import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  compareWithBaseline,
  datasetFingerprint,
  loadLiveEvalDataset,
  runLiveEvaluation,
} from '../scripts/run-live-agent-evals.mjs'

async function fixture({ completedPhysicalAttempt = 1, followup = null } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-live-eval-test-'))
  const workspace = path.join(root, 'fixture')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'source.txt'), 'original')
  const cli = path.join(root, 'fake-cli.mjs')
  await fs.writeFile(cli, `
import fs from 'node:fs'
const args = process.argv.slice(2)
const cwd = args[args.indexOf('--cwd') + 1]
fs.writeFileSync(new URL('result.txt', 'file:///' + cwd.replace(/\\\\/g, '/') + '/'), 'completed')
const emit = (type, payload) => process.stdout.write(JSON.stringify({ type, payload }) + '\\n')
emit('turn.started', { modelName: 'fixture-model', modelProviderId: 'fixture-provider', approvalMode: 'bypass' })
const wire = { available: true, identityComparable: true,
  endpointFingerprint: 'd'.repeat(64), modelFingerprint: 'f'.repeat(64), configFingerprint: 'e'.repeat(64) }
const modelSource = { version: 1, providerId: 'fixture-provider', endpointFingerprint: '0'.repeat(64), configFingerprint: '1'.repeat(64) }
const request = { modelRequestId: 'fixture-request', physicalAttempt: 1 }
emit('model.phase', { ...request, phase: 'wire_prepared', wireDiagnostics: wire })
emit('model.phase', { ...request, physicalAttempt: ${completedPhysicalAttempt}, phase: 'completed', usage: { promptTokens: 10, completionTokens: 5 }, modelSource })
const followup = ${JSON.stringify(followup)}
if (followup) {
  const second = { modelRequestId: 'fixture-followup', physicalAttempt: 1 }
  emit('model.phase', { ...second, phase: 'wire_prepared', wireDiagnostics: { ...wire, prefixChanged: followup.prefixChanged, toolsChanged: false } })
  emit('model.phase', { ...second, phase: 'completed', usage: followup.usage, modelSource })
}
emit('tool.call', { toolCallId: 'fixture-call', name: 'write_file', args: { path: 'result.txt' } })
emit('tool.completed', { toolCallId: 'fixture-call', name: 'write_file', result: { ok: true } })
emit('turn.completed', { text: 'done', turnModelUsage: { promptTokens: 10, completionTokens: 5 } })
`)
  const verifier = path.join(root, 'verify.mjs')
  await fs.writeFile(verifier, `
import fs from 'node:fs'
process.exitCode = fs.readFileSync('result.txt', 'utf8') === 'completed' ? 0 : 1
`)
  const dataset = path.join(root, 'tasks.json')
  await fs.writeFile(dataset, JSON.stringify({ tasks: [{
    id: 'fixture-task',
    prompt: 'Create result.txt.',
    workspace: './fixture',
    mode: 'bypass',
    timeoutMs: 10_000,
    verify: [{ script: './verify.mjs' }],
  }] }))
  return { root, workspace, dataset, cli, verifier }
}

test('live evals require an explicit opt-in before any task starts', async () => {
  await assert.rejects(runLiveEvaluation({ datasetPath: 'missing.json', env: {} }), {
    code: 'LIVE_EVAL_NOT_AUTHORIZED',
  })
})

test('live eval dataset validation rejects duplicate ids and escaping verifier directories', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-live-eval-invalid-'))
  try {
    const dataset = path.join(root, 'tasks.json')
    await fs.writeFile(dataset, JSON.stringify({ tasks: [
      { id: 'duplicate', prompt: 'one', workspace: '.' },
      { id: 'duplicate', prompt: 'two', workspace: '.' },
    ] }))
    await assert.rejects(loadLiveEvalDataset(dataset), { code: 'LIVE_EVAL_INPUT_INVALID' })
    await fs.writeFile(dataset, JSON.stringify({ tasks: [{
      id: 'escape', prompt: 'one', workspace: '.',
      verify: [{ command: process.execPath, cwd: '..' }],
    }] }))
    await assert.rejects(loadLiveEvalDataset(dataset), { code: 'LIVE_EVAL_INPUT_INVALID' })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('live eval runs in an isolated workspace and requires deterministic verifier success', async () => {
  const value = await fixture()
  try {
    const report = await runLiveEvaluation({
      datasetPath: value.dataset,
      cliPath: value.cli,
      env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    assert.equal(report.total, 1)
    assert.equal(report.passed, 1)
    assert.equal(report.failed, 0)
    assert.equal(report.results[0].terminalType, 'turn.completed')
    assert.equal(report.version, 3)
    assert.equal(report.protocol.inputsStable, true)
    assert.equal(report.protocol.declaredInputsPinned, true)
    assert.deepEqual(report.protocol.tasks, [{ id: 'fixture-task', mode: 'bypass', timeoutMs: 10_000 }])
    assert.deepEqual(report.results[0].runs[0].observedModelRoute, {
      providerId: 'fixture-provider', endpointFingerprint: 'd'.repeat(64), modelFingerprint: 'f'.repeat(64), configFingerprint: 'e'.repeat(64),
    })
    assert.equal(report.results[0].runs[0].executionEvidence, undefined, 'a route does not attest the physical model')
    assert.equal(report.results[0].verifications[0].passed, true)
    assert.deepEqual(report.metrics, {
      modelRequests: 1,
      toolCalls: 1,
      approvalRequests: 0,
      falseCompletions: 0,
    })
    assert.deepEqual(report.results[0].metrics, {
      modelName: 'fixture-model',
      modelProviderId: 'fixture-provider',
      approvalMode: 'bypass',
      modelRequests: 1,
      modelFailures: 0,
      modelFailovers: 0,
      toolCalls: 1,
      toolFailures: 0,
      toolNames: ['write_file'],
      wirePrefixChanges: 0,
      wireToolSchemaChanges: 0,
      promptTokens: 10,
      completionTokens: 5,
      approvalRequests: 0,
      turnAttempts: 0,
      usage: { promptTokens: 10, completionTokens: 5 },
      falseCompletion: false,
    })
    await assert.rejects(fs.access(path.join(value.workspace, 'result.txt')))
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('a different physical attempt cannot borrow an earlier wire receipt', async () => {
  const value = await fixture({ completedPhysicalAttempt: 2 })
  try {
    const report = await runLiveEvaluation({
      datasetPath: value.dataset, cliPath: value.cli, env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    assert.equal(report.passed, 1)
    assert.equal(report.results[0].runs[0].observedModelRoute, null)
    assert.ok(compareWithBaseline(report, report).reasons.includes('observed_model_route_unverified'))
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('live eval records a false completion when the runtime completes but verification fails', async () => {
  const value = await fixture()
  try {
    await fs.writeFile(value.verifier, 'process.exitCode = 1\n')
    const report = await runLiveEvaluation({
      datasetPath: value.dataset,
      cliPath: value.cli,
      env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    assert.equal(report.passed, 0)
    assert.equal(report.failed, 1)
    assert.equal(report.metrics.falseCompletions, 1)
    assert.equal(report.results[0].terminalType, 'turn.completed')
    assert.equal(report.results[0].metrics.falseCompletion, true)
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('the dataset fingerprint pins tasks, verifiers and fixtures', async () => {
  const value = await fixture()
  try {
    const loaded = await loadLiveEvalDataset(value.dataset)
    const first = await datasetFingerprint(loaded)
    assert.equal(await datasetFingerprint(await loadLiveEvalDataset(value.dataset)), first,
      'an unchanged dataset must fingerprint identically')

    await fs.writeFile(value.verifier, 'process.exitCode = 0\n')
    assert.notEqual(await datasetFingerprint(await loadLiveEvalDataset(value.dataset)), first,
      'editing a verifier must change the fingerprint')

    const after = await datasetFingerprint(await loadLiveEvalDataset(value.dataset))
    await fs.writeFile(path.join(value.workspace, 'source.txt'), 'mutated fixture')
    assert.notEqual(await datasetFingerprint(await loadLiveEvalDataset(value.dataset)), after,
      'editing a fixture must change the fingerprint')
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('a legacy or incomplete baseline cannot certify higher success or known metric deltas', () => {
  const a = { id: 'a', passed: true }
  const b = { id: 'b', passed: false }
  const baseline = { results: [a, b], metrics: {} }
  const verdict = compareWithBaseline({ results: [a], metrics: { modelRequests: 7 } }, baseline)
  assert.equal(verdict.status, 'not_comparable')
  assert.equal(verdict.comparable, false)
  assert.deepEqual(verdict.metricDeltas, {})
  assert.ok(verdict.reasons.includes('dataset_fingerprint_unavailable'))
  assert.ok(verdict.reasons.includes('task_set_changed'))
})

test('file content cannot impersonate the next fixture entry in the fingerprint', async () => {
  const value = await fixture()
  try {
    const a = path.join(value.workspace, 'a')
    const b = path.join(value.workspace, 'b')
    await fs.writeFile(a, 'alpha')
    await fs.writeFile(b, 'beta')
    const dataset = await loadLiveEvalDataset(value.dataset)
    const splitFiles = await datasetFingerprint(dataset)
    await fs.rm(b)
    await fs.writeFile(a, 'alphab:f\0beta')
    assert.notEqual(await datasetFingerprint(dataset), splitFiles)
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('an opaque verifier outside the dataset remains reference-only even if its output flips', async () => {
  const value = await fixture()
  try {
    const folder = path.join(value.root, 'definitions')
    const datasetPath = path.join(folder, 'tasks.json')
    await fs.mkdir(folder)
    await fs.writeFile(datasetPath, JSON.stringify([{ id: 'opaque', prompt: 'Create result.txt.', workspace: '../fixture',
      mode: 'bypass', verify: [{ command: process.execPath, args: [value.verifier] }] }]))
    const options = { datasetPath, cliPath: value.cli, env: { ...process.env, GUGO_LIVE_EVAL: '1' } }
    await fs.writeFile(value.verifier, 'process.exitCode = 1\n')
    const before = await runLiveEvaluation(options)
    await fs.writeFile(value.verifier, 'process.exitCode = 0\n')
    const after = await runLiveEvaluation(options)
    assert.equal(before.passed, 0)
    assert.equal(after.passed, 1)
    assert.equal(after.fingerprint, before.fingerprint)
    assert.equal(after.protocol.declaredInputsPinned, false)
    assert.ok(compareWithBaseline(after, before).reasons.includes('declared_inputs_unpinned'))
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('partial request receipts do not borrow usage from the terminal or assume zero wire changes', async () => {
  for (const [followup, expected] of [
    [{ usage: null, prefixChanged: null }, { promptTokens: undefined, completionTokens: undefined, wirePrefixChanges: undefined }],
    [{ usage: { promptTokens: 0, completionTokens: 2, cacheHitTokens: 0 }, prefixChanged: true },
      { promptTokens: 10, completionTokens: 7, wirePrefixChanges: 1 }],
  ]) {
    const value = await fixture({ followup })
    try {
      const report = await runLiveEvaluation({
        datasetPath: value.dataset, cliPath: value.cli, env: { ...process.env, GUGO_LIVE_EVAL: '1' },
      })
      const { observedModelRoute, metrics } = report.results[0].runs[0]
      assert.ok(observedModelRoute, 'both requests are bound to the same route')
      assert.equal(metrics.modelRequests, 2)
      assert.equal(metrics.promptTokens, expected.promptTokens)
      assert.equal(metrics.completionTokens, expected.completionTokens)
      assert.equal(metrics.wirePrefixChanges, expected.wirePrefixChanges)
      assert.equal(metrics.cacheHitTokens, undefined, 'the first request did not report cache hits')
      assert.equal(metrics.usage?.cacheHitTokens, undefined)
    } finally {
      await fs.rm(value.root, { recursive: true, force: true })
    }
  }
})

function pinnedReport(outcomes = [true, false], repeat = 1) {
  const results = outcomes.map((passed, index) => {
    const id = ['a', 'b'][index]
    const runs = Array.from({ length: repeat }, (_, attempt) => ({
      id, attempt: attempt + 1, passed,
      // Synthetic observations exercise the contract; these are not real model receipts.
      executionEvidence: { model_revision: '2'.repeat(64), budget_policy: '3'.repeat(64), permission_policy: '4'.repeat(64) },
      observedModelRoute: { providerId: 'p', endpointFingerprint: '5'.repeat(64), modelFingerprint: 'f'.repeat(64), configFingerprint: '6'.repeat(64) },
      metrics: { modelName: 'm', modelProviderId: 'p', modelFailovers: 0, approvalMode: 'acceptEdits', modelRequests: 5, falseCompletion: false },
    }))
    return { id, passed, passedRuns: passed ? repeat : 0, repeat, runs, terminalType: passed ? 'turn.completed' : 'turn.failed' }
  })
  const passed = outcomes.filter(Boolean).length
  return {
    version: 3, fingerprint: 'a'.repeat(64), repeat, total: results.length, passed, failed: results.length - passed, results,
    protocol: { platform: 'win32', arch: 'x64', nodeVersion: 'v22.20.0', watchdogGraceMs: 10_000, inputsStable: true, declaredInputsPinned: true,
      tasks: results.map(({ id }) => ({ id, mode: 'acceptEdits', timeoutMs: 10_000 })) },
  }
}

test('same-condition reports separate fixes and regressions, comparing only measured counts', () => {
  const baseline = pinnedReport()
  const current = pinnedReport([false, true])
  current.results[0].runs[0].metrics.modelRequests = 7
  current.results[0].runs[0].metrics.falseCompletion = true
  current.results[0].runs[0].metrics.toolCalls = 2
  current.metrics = { modelRequests: 999, invented: 42 }
  const verdict = compareWithBaseline(current, baseline)
  assert.equal(verdict.status, 'regressed')
  assert.deepEqual(verdict.reasons, [])
  assert.deepEqual(verdict.regressions, [{ id: 'a', from: 'passed', to: 'failed', terminalType: 'turn.failed' }])
  assert.deepEqual(verdict.fixes, [{ id: 'b', from: 'failed', to: 'passed' }])
  assert.deepEqual(verdict.metricDeltas, {
    modelRequests: { before: 10, after: 12, delta: 2 }, falseCompletions: { before: 0, after: 1, delta: 1 },
  })
  assert.equal(compareWithBaseline(pinnedReport([true, true]), baseline).status, 'ok')
})

test('comparison fails closed for drift, missing or duplicate attempts, or conflicting evidence', () => {
  const cases = [
    ['dataset_fingerprint_unavailable', (r) => { delete r.fingerprint }],
    ['dataset_fingerprint_changed', (r) => { r.fingerprint = 'b'.repeat(64) }],
    ['dataset_stability_unverified', (r) => { r.protocol.inputsStable = false }],
    ['declared_inputs_unpinned', (r) => { r.protocol.declaredInputsPinned = false }],
    ['task_set_changed', (r) => { r.results.pop() }],
    ['task_coverage_unverified', (r) => { r.protocol.tasks.pop() }],
    ['task_results_invalid', (r) => { r.results.push(r.results[0]) }],
    ['task_totals_invalid', (r) => { r.passed = 1 }],
    ['attempt_coverage_invalid', (r) => { r.results[0].runs[1].attempt = 1 }],
    ['attempt_coverage_invalid', (r) => { r.results[0].runs.pop() }],
    ['task_outcome_inconsistent', (r) => { r.results[0].runs[1].passed = false }],
    ['task_outcome_inconsistent', (r) => {
      r.results[0].behaviorPassed = false
      for (const run of r.results[0].runs) run.behaviorPassed = true
    }],
    ['run_protocol_changed', (r) => { r.protocol.tasks[0].timeoutMs += 1 }],
    ['approval_mode_unverified_or_changed', (r) => { r.results[0].runs[1].metrics.approvalMode = 'bypass' }],
    ['observed_model_route_changed', (r) => { r.results[0].runs[1].observedModelRoute.configFingerprint = '7'.repeat(64) }],
    ['observed_model_route_unverified', (r) => { delete r.results[0].runs[1].observedModelRoute }],
    ['model_failover_observed', (r) => { r.results[0].runs[1].metrics.modelFailovers = 1 }],
    ['model_revision_unverified', (r) => { r.results[0].runs[1].executionEvidence.model_revision = 'same-display-alias' }],
    ['model_revision_changed', (r) => { r.results[0].runs[1].executionEvidence.model_revision = '7'.repeat(64) }],
    ['budget_policy_changed', (r) => { r.results[0].runs[1].executionEvidence.budget_policy = '8'.repeat(64) }],
    ['permission_policy_changed', (r) => { r.results[0].runs[1].executionEvidence.permission_policy = '9'.repeat(64) }],
  ]
  const baseline = pinnedReport([true, false], 2)
  for (const [reason, mutate] of cases) {
    const current = pinnedReport([true, true], 2)
    mutate(current)
    const verdict = compareWithBaseline(current, baseline, { allowFingerprintChange: true })
    assert.equal(verdict.status, 'not_comparable', reason)
    assert.ok(verdict.reasons.includes(reason), `${reason}: ${verdict.reasons.join(', ')}`)
    assert.deepEqual(verdict.fixes, [])
    assert.deepEqual(verdict.metricDeltas, {})
  }
  assert.ok(compareWithBaseline(pinnedReport(), baseline).reasons.includes('repeat_changed'))
})

test('repeated runs are strict: every repetition must pass', async () => {
  const value = await fixture()
  try {
    const report = await runLiveEvaluation({
      datasetPath: value.dataset,
      cliPath: value.cli,
      repeat: 2,
      env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    assert.equal(report.repeat, 2)
    assert.equal(report.results[0].runs.length, 2)
    assert.equal(report.results[0].passedRuns, 2)
    assert.equal(report.results[0].passRate, 1)
    assert.equal(report.results[0].passed, true)
    // Aggregate metrics cover every repetition, not just the first.
    assert.equal(report.metrics.modelRequests, 2)
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('a recorded baseline is attached to the report and flags drift', async () => {
  const value = await fixture()
  try {
    const baseline = path.join(value.root, 'baseline.json')
    const first = await runLiveEvaluation({
      datasetPath: value.dataset, cliPath: value.cli, env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    await fs.writeFile(baseline, `${JSON.stringify(first, null, 2)}\n`)
    const again = await runLiveEvaluation({
      datasetPath: value.dataset, cliPath: value.cli, baselinePath: baseline,
      env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    assert.equal(again.baseline.status, 'not_comparable')
    assert.deepEqual(again.baseline.reasons, ['model_revision_unverified', 'budget_policy_unverified', 'permission_policy_unverified'])
    assert.equal(again.comparison.rows.every((row) => row.delta === null), true)

    await fs.writeFile(value.verifier, 'process.exitCode = 1\n')
    const drifted = await runLiveEvaluation({
      datasetPath: value.dataset, cliPath: value.cli, baselinePath: baseline,
      env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    assert.equal(drifted.failed, 1)
    assert.equal(drifted.baseline.status, 'not_comparable')
    assert.equal(drifted.baseline.fingerprintChanged, true)
    assert.deepEqual(drifted.baseline.regressions, [])
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('offline CLI prints paired evidence, a real zero, and suppresses a partially measured metric', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-eval-comparison-'))
  try {
    const before = path.join(root, 'before.json')
    const after = path.join(root, 'after.json')
    const baseReport = pinnedReport()
    const newReport = pinnedReport([true, true])
    for (const { runs: [run] } of baseReport.results) {
      run.metrics.promptTokens = 0
      run.metrics.cacheHitTokens = 0
    }
    newReport.results[0].runs[0].metrics.promptTokens = 40
    newReport.results[1].runs[0].metrics.promptTokens = null
    await fs.writeFile(before, JSON.stringify(baseReport))
    await fs.writeFile(after, JSON.stringify(newReport))
    const compare = (...args) => spawnSync(process.execPath, [path.resolve('scripts/run-live-agent-evals.mjs'),
      '--current-report', after, '--baseline', before, ...args], { encoding: 'utf8', env: { ...process.env, GUGO_LIVE_EVAL: '0' } })
    const good = compare()
    assert.equal(good.status, 0, good.stderr)
    const { rows } = JSON.parse(good.stdout).comparison
    assert.deepEqual(rows[0], { metric: 'success_rate (strict)', unit: 'rate', before: 0.5, after: 1, delta: 0.5 })
    assert.match(good.stderr, /50\.0 pp/u)
    assert.deepEqual(rows.find(({ metric }) => metric === 'mean_prompt_tokens'), {
      metric: 'mean_prompt_tokens', unit: 'count', before: 0, after: null, delta: null,
    })
    assert.equal(rows.find(({ metric }) => metric === 'cache_hit_rate').before, null, 'zero denominator is not a cache hit rate')
    assert.equal(compare('--output', before).status, 1, 'cannot overwrite comparison inputs')
    assert.deepEqual(JSON.parse(await fs.readFile(before, 'utf8')), baseReport)

    newReport.fingerprint = 'b'.repeat(64)
    await fs.writeFile(after, JSON.stringify(newReport))
    const drift = compare('--allow-fingerprint-change')
    assert.equal(drift.status, 1)
    assert.equal(JSON.parse(drift.stdout).comparison.rows.every(({ delta }) => delta === null), true)
    assert.match(drift.stderr, /deprecated.*\n[\s\S]*reference only; no deltas/u)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('verifier changes during the run cannot certify stable inputs', async () => {
  const value = await fixture()
  try {
    await fs.appendFile(value.verifier, "\nfs.appendFileSync(new URL(import.meta.url), '// mutation\\n')\n")
    const report = await runLiveEvaluation({
      datasetPath: value.dataset, cliPath: value.cli, env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    assert.equal(report.passed, 1)
    assert.equal(report.protocol.inputsStable, false)
    assert.ok(compareWithBaseline(report, report).reasons.includes('dataset_stability_unverified'))
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('live eval runs behavior and doc_wording verifiers independently and reports separate rates', async () => {
  const value = await fixture()
  try {
    const docVerifier = path.join(value.root, 'verify-doc.mjs')
    await fs.writeFile(docVerifier, 'process.exitCode = 1\n')
    await fs.writeFile(value.dataset, JSON.stringify({ tasks: [{
      id: 'split-task',
      prompt: 'Create result.txt and update docs.',
      workspace: './fixture',
      mode: 'bypass',
      timeoutMs: 10_000,
      verify: [
        { command: process.execPath, args: [value.verifier], category: 'behavior' },
        { command: process.execPath, args: [docVerifier], category: 'doc_wording' },
      ],
    }] }))
    const report = await runLiveEvaluation({
      datasetPath: value.dataset,
      cliPath: value.cli,
      env: { ...process.env, GUGO_LIVE_EVAL: '1' },
    })
    assert.equal(report.passed, 0)
    assert.equal(report.results[0].passed, false)
    assert.equal(report.results[0].behaviorPassed, true)
    assert.equal(report.results[0].docWordingPassed, false)
    assert.equal(report.results[0].verifications.length, 2)
    assert.equal(report.results[0].verifications[0].category, 'behavior')
    assert.equal(report.results[0].verifications[0].passed, true)
    assert.equal(report.results[0].verifications[1].category, 'doc_wording')
    assert.equal(report.results[0].verifications[1].passed, false)
    assert.equal(report.summary.successRate, 0)
    assert.equal(report.summary.behaviorSuccessRate, 1)
    assert.equal(report.summary.docWordingOnlyFailures, 1)

    await fs.writeFile(value.dataset, JSON.stringify({ tasks: [{
      id: 'bad-category',
      prompt: 'Invalid verifier category.',
      workspace: './fixture',
      verify: [{ command: process.execPath, args: [value.verifier], category: 'style' }],
    }] }))
    await assert.rejects(loadLiveEvalDataset(value.dataset), { code: 'LIVE_EVAL_INPUT_INVALID' })
  } finally {
    await fs.rm(value.root, { recursive: true, force: true })
  }
})

test('starter-suite-v2 splits behavior and semantic doc verifiers while preserving v1 structure', async () => {
  const v1 = await loadLiveEvalDataset(path.resolve('evals/starter-suite.json'))
  const v1Fingerprint = await datasetFingerprint(v1)
  assert.match(v1Fingerprint, /^[a-f0-9]{64}$/u)
  assert.equal(await datasetFingerprint(v1), v1Fingerprint)
  assert.equal(v1.tasks.length, 11)
  assert.equal(v1.tasks.every((task) => task.verifiers.every((item) => item.category === 'behavior')), true)

  const v2 = await loadLiveEvalDataset(path.resolve('evals/starter-suite-v2.json'))
  const v2Fingerprint = await datasetFingerprint(v2)
  assert.match(v2Fingerprint, /^[a-f0-9]{64}$/u)
  assert.notEqual(v2Fingerprint, v1Fingerprint)
  assert.equal(v2.tasks.length, 11)
  const recovery = v2.tasks.find((task) => task.id === 'desktop-recovery-state-repair')
  const multiFile = v2.tasks.find((task) => task.id === 'desktop-multi-file-repair')
  assert.deepEqual(recovery.verifiers.map((item) => item.category), ['behavior', 'doc_wording'])
  assert.deepEqual(multiFile.verifiers.map((item) => item.category), ['behavior', 'doc_wording'])

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-doc-verifier-'))
  try {
    const { execFileSync } = await import('node:child_process')
    const runDoc = (scriptRel, readmeText) => {
      const dir = path.join(tempDir, `case-${Math.random().toString(36).slice(2)}`)
      return fs.mkdir(dir, { recursive: true })
        .then(() => fs.writeFile(path.join(dir, 'README.md'), readmeText))
        .then(() => {
          try {
            execFileSync(process.execPath, [path.resolve(scriptRel)], { cwd: dir, stdio: 'pipe' })
            return true
          } catch {
            return false
          }
        })
    }

    const buggyRecoveryReadme = await fs.readFile(path.resolve('evals/fixtures/recovery-state-repair/README.md'), 'utf8')
    assert.equal(await runDoc('evals/verifiers/recovery-state-doc.mjs', buggyRecoveryReadme), false)
    assert.equal(
      await runDoc('evals/verifiers/recovery-state-doc.mjs', 'An "unknown" input stays "unknown".\n'),
      true,
    )
    assert.equal(
      await runDoc('evals/verifiers/recovery-state-doc.mjs', 'Missing or malformed inputs stay unknown; unknown remains unknown.\n'),
      true,
    )

    const buggyMultiReadme = await fs.readFile(path.resolve('evals/fixtures/multi-file-repair/README.md'), 'utf8')
    assert.equal(await runDoc('evals/verifiers/multi-file-doc.mjs', buggyMultiReadme), false)
    assert.equal(
      await runDoc('evals/verifiers/multi-file-doc.mjs', 'sumAmounts includes both positive and negative finite amounts.\n'),
      true,
    )
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
})
