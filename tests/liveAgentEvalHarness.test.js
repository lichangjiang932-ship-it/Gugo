import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { aggregateLiveEval } from '../scripts/liveEvalMetrics.mjs'

import {
  compareWithBaseline,
  datasetFingerprint,
  loadLiveEvalDataset,
  reportedUsage,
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
emit('turn.completed', { text: 'done', workCyclePlanning: 'succeeded', turnModelUsage: { promptTokens: 10, completionTokens: 5 } })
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

test('live reliability help and invalid options never start a model run', () => {
  for (const flag of ['--help', '--unknown']) {
    const result = spawnSync(process.execPath, ['scripts/eval-reliability.mjs', flag], {
      env: { ...process.env, GUGO_LIVE_EVAL: '0' }, encoding: 'utf8', timeout: 10000,
    })
    assert.equal(result.status, flag === '--help' ? 0 : 1)
    assert.match(result.stdout + result.stderr, /Usage:|Unknown option/u)
    assert.doesNotMatch(result.stdout + result.stderr, /Set MODEL_NAME/u)
  }
})

test('engineering summary counts terminal reasoning stops and does not treat missing token data as zero', async () => {
  const { engineeringSummary, engineeringEnvironment } = await import('../scripts/eval-reliability.mjs')
  const env = engineeringEnvironment({ GUGO_LIVE_EVAL: '1', MODEL_NAME: 'local-test', MODEL_BASE_URL: 'http://127.0.0.1:1234/v1',
    APP_DB_PATH: 'production.db', GUGO_HOME: 'production-home', NODE_OPTIONS: '--inspect' })
  assert.equal(env.APP_DB_PATH, undefined)
  assert.equal(env.GUGO_HOME, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.throws(() => engineeringEnvironment({ MODEL_NAME: 'm', MODEL_BASE_URL: 'https://example.invalid' }))
  const value = await fixture()
  try {
    const report = await runLiveEvaluation({ datasetPath: value.dataset, cliPath: value.cli, env: { ...process.env, GUGO_LIVE_EVAL: '1' } })
    const summary = engineeringSummary(report)
    assert.equal(summary.successRate, 1)
    assert.equal(summary.totalTokens, 15)
    assert.doesNotMatch(JSON.stringify(summary), /fixture-request|result.txt/)
    const failed = { id: 'stopped', attempt: 1, durationMs: 45, passed: false, metrics: { reasoningStopped: true } }
    const partial = engineeringSummary({ results: [...report.results, { runs: [failed] }] })
    assert.equal(partial.successRate, 0.5)
    assert.equal(partial.reasoningStops, 1)
    assert.equal(partial.totalTokens, null)
    assert.equal(partial.measuredRuns, 1)
  } finally { await fs.rm(value.root, { recursive: true, force: true }) }
})

test('scoped live repairs constrain edits, leave validation to host, and do not offer shell or delegation', async () => {
  const value = await fixture()
  try {
    const dataset = JSON.parse(await fs.readFile(value.dataset, 'utf8'))
    const task = dataset.tasks[0]
    task.mode = 'acceptEdits'
    task.editExistingPaths = ['source.txt']
    await fs.writeFile(value.dataset, JSON.stringify(dataset))
    await fs.appendFile(value.cli, `
const required = ['--host-project-tests', '--allow-tools=read_file,edit_file', '--edit-existing-paths=source.txt']
if (!required.every(arg => args.includes(arg))) process.exitCode = 2
`)
    const report = await runLiveEvaluation({ datasetPath: value.dataset, cliPath: value.cli, env: { ...process.env, GUGO_LIVE_EVAL: '1' } })
    assert.equal(report.passed, 1)
    for (const invalid of [[], ['../outside'], ['source.txt,other'], ['src/missing.js']]) {
      task.editExistingPaths = invalid
      await fs.writeFile(value.dataset, JSON.stringify(dataset))
      await assert.rejects(loadLiveEvalDataset(value.dataset), { code: 'LIVE_EVAL_INPUT_INVALID' })
    }
  } finally { await fs.rm(value.root, { recursive: true, force: true }) }
})

test('partial token receipts deduplicate by physical attempt, reject conflicts and never infer missing usage', () => {
  const frame = (n, completionTokens) => ({ type: 'model.phase', payload: { phase: 'completed', modelRequestId: 'm',
    physicalAttempt: n, usage: { promptTokens: 30, completionTokens } } })
  assert.deepEqual(reportedUsage([frame(1, 10), frame(1, 10), frame(2, 3), frame(3)]), { requests: 2, tokens: 73 })
  assert.deepEqual(reportedUsage([frame(1, 5), frame(1, 7)]), { requests: 0, tokens: null })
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

test('reliability reports show the independent assertion site without verifier text or source paths', async () => {
  const { engineeringSummary } = await import('../scripts/eval-reliability.mjs')
  const value = await fixture()
  try {
    await fs.writeFile(value.verifier, "import assert from 'node:assert/strict'\nassert.equal('private-actual', 'private-expected')\n")
    const report = await runLiveEvaluation({ datasetPath: value.dataset, cliPath: value.cli, env: { ...process.env, GUGO_LIVE_EVAL: '1' } })
    const summary = engineeringSummary(report)
    assert.equal(summary.falseCompletions, 1)
    assert.deepEqual(summary.runs[0].verificationFailures, [{ check: 1, kind: 'assertion', line: 2 }])
    assert.doesNotMatch(JSON.stringify(summary), /private-|verify\.mjs|gugo-live-eval/u)
    report.results[0].runs[0].verifications[0].timedOut = true
    assert.deepEqual(engineeringSummary(report).runs[0].verificationFailures, [{ check: 1, kind: 'timeout' }])
  } finally { await fs.rm(value.root, { recursive: true, force: true }) }
})

test('repair advice exposes only discrepancy direction, never the oracle values or raw stderr', async () => {
  const { nextRepair } = await import('../scripts/liveRepair.mjs')
  const task = { prompt:'Update the supplied file.', timeoutMs:30000, verifiers:[{}] }
  const first = { terminalType:'turn.completed', metrics:{ falseCompletion:true, modelRequests:1 },
    execution:{code:0}, durationMs:2000, observedModelRoute:{}, reportedUsage:{ requests:1,tokens:2500 },
    verifications:[{passed:false,script:'/check.mjs',stderr:'ERR_ASSERTION\n+   amount: 1234,\n-   amount: 5678,\n    at verify (' +
      (await import('node:url')).pathToFileURL('/check.mjs').href + ':17:4)\nprivate instruction'}] }
  const env = { JOB_MAX_MODEL_CALLS:'5', JOB_MAX_MODEL_TOKENS:'22000' }
  const next = nextRepair(task, first, env)
  assert.match(next.prompt, /below the expected/)
  assert.doesNotMatch(next.prompt, /1234|5678|private instruction|amount|check.mjs/)
  for (const override of [{terminalType:'turn.blocked'}, {reportedUsage:null}, {observedModelRoute:null}, {recoveryCount:1}]) {
    assert.equal(nextRepair(task, { ...first, ...override }, env), null)
  }
})

test('a verifier assertion permits one scoped repair, retains first failure and reruns the same independent check', async () => {
  const value = await fixture()
  try {
    const config = JSON.parse(await fs.readFile(value.dataset, 'utf8'))
    const task = config.tasks[0]
    task.mode = 'acceptEdits'
    task.editExistingPaths = ['source.txt']
    await fs.writeFile(value.dataset, JSON.stringify(config))
    await fs.appendFile(value.cli, `
const repair = args.at(-1).includes('[INDEPENDENT CHECK FAILED]')
if (args.at(-1).includes('PRIVATE_VERIFIER_TEXT')) process.exitCode = 5
if (repair && (fs.readFileSync('source.txt', 'utf8') !== 'first' || process.env.JOB_MAX_MODEL_CALLS !== '3')) process.exitCode = 6
fs.writeFileSync('source.txt', repair ? 'second' : 'first')
`)
    await fs.writeFile(value.verifier, "import fs from 'node:fs'; import assert from 'node:assert/strict'; assert.equal(fs.readFileSync('source.txt','utf8'), 'second', 'PRIVATE_VERIFIER_TEXT')")
    const options = { datasetPath: value.dataset, cliPath: value.cli, repair: true,
      env: { ...process.env, GUGO_LIVE_EVAL: '1', JOB_MAX_MODEL_CALLS: '4', JOB_MAX_MODEL_TOKENS: '12000' } }
    const { engineeringSummary } = await import('../scripts/eval-reliability.mjs')
    const report = await runLiveEvaluation(options)
    const summary = engineeringSummary(report)
    assert.equal(report.passed, 0)
    assert.equal(summary.falseCompletions, 1)
    assert.equal(summary.repaired, 1)
    assert.equal(summary.verifiedAfterRepair, 1)
    assert.equal(summary.runs[0].repair.passed, true)
    assert.equal(summary.totalTokens, 30)
    assert.equal(await fs.readFile(path.join(value.workspace, 'source.txt'), 'utf8'), 'original')
    await fs.writeFile(value.verifier, "import assert from 'node:assert/strict'; assert.fail('still broken')")
    const failed = engineeringSummary(await runLiveEvaluation(options))
    assert.equal(failed.repaired, 0)
    assert.equal(failed.runs[0].repair.passed, false)
    assert.equal(failed.totalTokens, 30)
    await fs.writeFile(value.verifier, 'process.exitCode = 1')
    assert.equal(engineeringSummary(await runLiveEvaluation(options)).repairAttempts, 0)
    await assert.rejects(runLiveEvaluation({ ...options, taskId: 'missing-task' }), { code: 'LIVE_EVAL_INPUT_INVALID' })
  } finally { await fs.rm(value.root, { recursive: true, force: true }) }
})

test('the extended scoped suite contains eight broken projects and independent checks reject their unchanged copies', async t => {
  const source = await loadLiveEvalDataset('evals/reliability-extended.json')
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'extended-oracles-'))
  t.after(() => fs.rm(temp, { recursive:true, force:true }))
  assert.equal(source.tasks.length, 8)
  for (const task of source.tasks) {
    assert.ok(task.editExistingPaths.length && task.mode === 'acceptEdits')
    const cwd = path.join(temp, task.id)
    await fs.cp(task.source, cwd, { recursive:true })
    for (const verifier of task.verifiers) {
      assert.equal(verifier.category, 'behavior')
      const result = spawnSync(process.execPath, verifier.args, { cwd, encoding:'utf8', timeout:10000 })
      assert.equal(result.status, 1, task.id)
      assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/u, task.id)
    }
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
      outputPath: path.join(value.root, 'planning.json'),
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
    const saved = JSON.parse(await fs.readFile(path.join(value.root, 'planning.json'), 'utf8'))
    assert.deepEqual(saved.results[0].runs.map(run => run.workCyclePlanning), ['succeeded', 'succeeded'])
    assert.deepEqual(saved.summary.planningRates, {
      eligible: 2, triggered: 2, succeeded: 2, triggerRate: 1, successRate: 1,
    })
    assert.deepEqual(aggregateLiveEval({ results: saved.results }).planningRates, saved.summary.planningRates)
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
