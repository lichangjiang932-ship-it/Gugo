import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { sha256 } from '../benchmarks/shared/readEvidenceFile.mjs'
import { evaluateOfficialSweBenchRun } from '../benchmarks/swe-bench/evaluateOfficialRun.mjs'
import { inspectHarborResult } from '../benchmarks/terminal-bench/inspect-harbor-result.mjs'
import test from 'node:test'
import { aggregateBenchmarkRuns, renderBenchmarkMarkdown } from '../benchmarks/shared/benchmarkTelemetry.mjs'
import * as evidence from '../benchmarks/shared/officialEvidence.mjs'

const instance = { instanceId: 'example__project-1', runs: [{ passed: true, telemetry: { terminalType: 'turn.completed' } }] }

test('public source and successful patch generation do not imply external evaluation', () => {
  const report = aggregateBenchmarkRuns({ scope: 'third_party_public', instances: [instance],
    environment: { isOfficialLeaderboardScore: true, officialHarnessEvaluated: true } })
  assert.equal(report.provenance.isOfficialLeaderboardScore, false)
  assert.equal(report.provenance.officialHarnessEvaluated, false)
  assert.equal(report.metrics.scoreBasis, 'adapter_checks')
  assert.equal(report.metrics.resolveRate, 1)
  assert.match(renderBenchmarkMarkdown(report), /Adapter pass rate/)
  assert.doesNotMatch(renderBenchmarkMarkdown(report), /OFFICIAL THIRD-PARTY BENCHMARK|Resolve Rate \(strict\)/)
})

const ids = ['example__project-1', 'example__project-2']
const sweReport = {
  total_instances: 2, submitted_instances: 2, submitted_ids: ids,
  resolved_instances: 1, resolved_ids: ids.slice(0, 1),
  unresolved_instances: 1, unresolved_ids: ids.slice(1),
  empty_patch_instances: 0, empty_patch_ids: [], error_instances: 0, error_ids: [],
  incomplete_ids: [], completed_instances: 2, completed_ids: ids,
}
// Upstream reports all IDs without predictions as incomplete when not filtered by --instance_ids.
const notSubmitted = ['example__project-3', 'example__project-4']
const subsetReport = { ...sweReport, total_instances: 4, incomplete_ids: notSubmitted, schema_version: 2 }
const exit = { exitCode: 0, timedOut: false }
const cases = ids.map(instanceId => ({ ...instance, instanceId }))

function fromSwe(result, execution = exit) {
  return evidence.evaluateSweBenchEvidence({ expectedIds: ids, report: result, execution })
}

test('official SWE results are independent of adapter passes and do not claim the leaderboard', () => {
  const official = fromSwe(sweReport)
  const report = aggregateBenchmarkRuns({ scope: 'third_party_pilot', instances: cases, official })
  assert.equal(report.provenance.officialHarnessEvaluated, true)
  assert.equal(report.provenance.isOfficialLeaderboardScore, false)
  assert.equal(report.metrics.resolveRate, 1, 'adapter checks are preserved as compatibility metrics')
  assert.equal(report.official.resolveRate, 0.5)
  assert.deepEqual(report.instances.map(row => row.officialOutcome), ['resolved', 'unresolved'])
  assert.match(renderBenchmarkMarkdown(report), /Official selected-set resolution.*1 \/ 2/)
})

test('SWE reports that include the dataset complement score only the exact submitted subset', () => {
  const official = fromSwe(subsetReport)
  assert.equal(official.status, 'complete')
  assert.equal(official.selectedCount, 2)
  assert.equal(official.resolveRate, 0.5)
  assert.deepEqual(official.outcomes.map(row => row.instanceId), ids)
  const report = aggregateBenchmarkRuns({ scope: 'third_party_pilot', instances: cases, official })
  assert.equal(report.provenance.officialHarnessEvaluated, true)
  assert.equal(report.provenance.isOfficialLeaderboardScore, false)
  assert.match(renderBenchmarkMarkdown(report), /Official selected-set resolution.*1 \/ 2/)
})

test('SWE subset accounting rejects duplicate, overlapping, foreign, or missing IDs', () => {
  for (const [label, overrides] of [
    ['missing submitted IDs', { submitted_ids: undefined }],
    ['duplicate submitted ID', { submitted_ids: [ids[0], ids[0]] }],
    ['foreign submitted ID', { submitted_ids: [ids[0], notSubmitted[0]] }],
    ['reported submitted count mismatch', { submitted_instances: 4 }],
    ['dataset total does not balance', { total_instances: 5 }],
    ['non-integer dataset total', { total_instances: 4.5 }],
    ['duplicate incomplete ID', { incomplete_ids: [notSubmitted[0], notSubmitted[0]] }],
    ['selected ID marked incomplete', { incomplete_ids: [ids[1], notSubmitted[0]] }],
    ['invalid incomplete ID', { incomplete_ids: [false, notSubmitted[0]] }],
    ['foreign scored ID', { unresolved_ids: [notSubmitted[0]] }],
    ['duplicate scored ID', { resolved_ids: [ids[0], ids[0]], resolved_instances: 2 }],
    ['conflicting verdict', { unresolved_ids: [ids[0]] }],
  ]) {
    const official = fromSwe({ ...subsetReport, ...overrides })
    assert.equal(official.status, 'invalid_evidence', label)
    assert.equal(official.resolveRate, null, label)
  }
})

test('ungraded selected SWE instances stay partial even with valid dataset subset counts', () => {
  const official = fromSwe({ ...subsetReport, unresolved_ids: [], unresolved_instances: 0,
    error_ids: [ids[1]], error_instances: 1, completed_ids: [ids[0]], completed_instances: 1 })
  assert.equal(official.status, 'partial')
  assert.equal(official.resolveRate, null)
  assert.deepEqual(official.outcomes.map(row => row.outcome), ['resolved', 'evaluation_error'])
  const report = aggregateBenchmarkRuns({ scope: 'third_party_pilot', instances: cases, official })
  assert.equal(report.provenance.officialHarnessEvaluated, false)
  assert.equal(report.provenance.isOfficialLeaderboardScore, false)
  assert.doesNotMatch(renderBenchmarkMarkdown(report), /Official selected-set resolution/)
})

test('exit zero alone, stale/foreign IDs, conflicts and unscored cases do not produce a score', () => {
  for (const result of [null, { ...sweReport, submitted_ids: [ids[0], 'foreign'] },
    { ...sweReport, unresolved_ids: [ids[0]] }, { ...sweReport, unresolved_ids: [ids[1], ids[1]] },
    { ...sweReport, unresolved_ids: [], unresolved_instances: 0 },
    { ...sweReport, infra_failure_ids: [ids[1]] }]) {
    const official = fromSwe(result)
    assert.notEqual(official.status, 'complete')
    assert.equal(official.resolveRate, null)
  }
  assert.equal(fromSwe(sweReport, { exitCode: 0, timedOut: true }).status, 'harness_failed')
  assert.equal(fromSwe(sweReport, { exitCode: 2, timedOut: false }).status, 'harness_failed')
  const foreign = aggregateBenchmarkRuns({ scope: 'third_party_public', instances: cases.slice(0, 1), official: fromSwe(sweReport) })
  assert.equal(foreign.provenance.officialHarnessEvaluated, false)
})

test('SWE empty patch is classified as such, never a successful scored prediction', () => {
  const official = fromSwe({ ...sweReport, unresolved_ids: [], unresolved_instances: 0,
    completed_ids: [ids[0]], completed_instances: 1, empty_patch_ids: [ids[1]], empty_patch_instances: 1 })
  assert.equal(official.status, 'complete')
  assert.deepEqual(official.outcomes.map(row => row.outcome), ['resolved', 'empty_patch'])
  assert.equal(official.resolveRate, 0.5)
})

const harborTrial = (name, reward, extra = {}) => ({ id: `trial-${name}`, trial_name: `${name}__trial`,
  task_name: name, finished_at: '2026-01-01T11:00:00Z', verifier_result: { rewards: { reward } }, ...extra })
const job = { id: 'upstream-job', finished_at: '2026-01-01T12:00:00Z', n_total_trials: 2,
  trial_results: [harborTrial(ids[0], 1), harborTrial(ids[1], 0)] }
function fromHarbor(report, execution = exit, runId = job.id) {
  return evidence.evaluateHarborEvidence({ expectedIds: ids, report, execution, runId })
}

test('Harbor evaluation requires a finished upstream job and exactly one binary verifier receipt per selected task', () => {
  assert.equal(fromHarbor(job).resolveRate, 0.5)
  assert.equal(fromHarbor(job, exit, 'earlier-job').resolveRate, null)
  assert.equal(fromHarbor({ ...job, trial_results: [job.trial_results[0]] }).resolveRate, null)
  assert.equal(fromHarbor({ ...job, finished_at: null }).resolveRate, null)
  assert.equal(fromHarbor({ ...job, trial_results: [job.trial_results[0], job.trial_results[0]] }).resolveRate, null)
  assert.equal(fromHarbor({ ...job, trial_results: [job.trial_results[0], harborTrial(ids[1], '0')] }).resolveRate, null)
  assert.equal(fromHarbor({ ...job, trial_results: [job.trial_results[0], harborTrial(ids[1], 0, { exception_info: { exception_type: 'VerifierTimeout' } })] }).resolveRate, null)
})

async function fixtureDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-official-evidence-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

const success = { code: 0, timedOut: false, stdout: 'Resolved 100%', stderr: '' }

async function sweInvocationFixture(t) {
  const output = await fixtureDir(t)
  const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  const predictions = jsonl(ids.map(instance_id => ({
    instance_id, model_name_or_path: 'gugo/test', model_patch: 'synthetic patch; not executed',
  })))
  const snapshot = { dataset: jsonl(ids.map(instance_id => ({ instance_id }))), predictions, emptyPatchIds: [] }
  const evaluate = (runHarness) => evaluateOfficialSweBenchRun({ output, snapshot, expectedIds: ids,
    modelTag: 'gugo/test', pythonBin: 'python', evalWorkers: 1, timeoutMs: 10_000, runHarness })
  return { evaluate, output, predictions }
}

async function writeSweResults(cwd, runId, report, layout = 'evaluation') {
  const dir = path.join(cwd, 'logs', layout, runId)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'results.json'), JSON.stringify(report))
}

test('SWE evaluation reads the official results.json layout and binds its bytes to the invocation', async t => {
  const { evaluate, predictions } = await sweInvocationFixture(t)
  const official = await evaluate(async (_bin, args, { cwd }) => {
    const runId = args.at(-1)
    assert.equal(path.basename(cwd), runId)
    await writeSweResults(cwd, runId, sweReport)
    return success
  })
  assert.equal(official.resolveRate, 0.5)
  assert.equal(official.source.reportFile, `${official.source.runId}/logs/evaluation/${official.source.runId}/results.json`)
  assert.equal(official.source.reportSha256, sha256(JSON.stringify(sweReport)))
  assert.equal(official.source.predictionsSha256, sha256(predictions))
  assert.match(official.source.harnessDatasetSha256, /^[a-f0-9]{64}$/u)
})

test('SWE scoring inherits only required OS state, never arbitrary credential variables', async t => {
  const { evaluate } = await sweInvocationFixture(t)
  const arbitrary = ['GUGO_FIXTURE_AUTH', 'MODEL_API_KEY', 'PYTHONPATH', 'DOCKER_AUTH_CONFIG']
  const saved = new Map(arbitrary.map(name => [name, process.env[name]]))
  for (const name of arbitrary) process.env[name] = 'test-fixture-value'
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const result = await evaluate(async (_bin, args, { cwd, env }) => {
    for (const name of arbitrary) assert.equal(Object.keys(env).some(key => key.toUpperCase() === name), false, name)
    assert.equal(env.PYTHONUTF8, '1')
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH')
    if (pathKey) assert.equal(env[pathKey], process.env[pathKey])
    await writeSweResults(cwd, args.at(-1), sweReport)
    return success
  })
  assert.equal(result.resolveRate, 0.5)
})

test('SWE rejects conflicting result layouts instead of choosing a score', async t => {
  const { evaluate } = await sweInvocationFixture(t)
  const conflicting = { ...sweReport, resolved_ids: ids, resolved_instances: 2, unresolved_ids: [], unresolved_instances: 0 }
  const official = await evaluate(async (_bin, args, { cwd }) => {
    await writeSweResults(cwd, args.at(-1), sweReport)
    await writeSweResults(cwd, args.at(-1), conflicting, 'run_evaluation')
    return success
  })
  assert.equal(official.status, 'invalid_evidence')
  assert.equal(official.resolveRate, null)
  assert.equal(official.source.reportFile, undefined)
})

test('SWE evaluation reads the invocation directory, not an old output-root report or changed predictions', async t => {
  const { evaluate, output } = await sweInvocationFixture(t)
  const writeLegacy = (dir, args) => fs.writeFile(path.join(dir, `gugo__test.${args.at(-1)}.json`), JSON.stringify(sweReport))
  const stale = await evaluate(async (_bin, args, { cwd }) => {
    await writeLegacy(output, args)
    await writeSweResults(output, args.at(-1), sweReport)
    await writeSweResults(cwd, 'earlier-run', sweReport)
    return success
  })
  assert.equal(stale.status, 'invalid_evidence')
  assert.equal(stale.resolveRate, null)
  const verified = await evaluate(async (_bin, args, { cwd }) => { await writeLegacy(cwd, args); return success })
  assert.equal(verified.resolveRate, 0.5)
  const oldLogLayout = await evaluate(async (_bin, args, { cwd }) => {
    await writeSweResults(cwd, args.at(-1), sweReport, 'run_evaluation')
    return success
  })
  assert.equal(oldLogLayout.resolveRate, 0.5)
  const changed = await evaluate(async (_bin, args, { cwd }) => {
    await writeLegacy(cwd, args)
    await fs.appendFile(args[args.indexOf('--predictions_path') + 1], '\nchanged')
    return success
  })
  assert.equal(changed.resolveRate, null)
})

test('offline Harbor readback binds exact artifact bytes and never accepts the local runner trial export', async t => {
  const dir = await fixtureDir(t)
  const manifestFile = path.join(dir, 'selected.json'), resultFile = path.join(dir, 'result.json')
  const executionFile = path.join(dir, 'execution.json')
  const manifest = JSON.stringify({ dataset: 'terminal-bench@2.0', taskIds: ids })
  const receipt = async result => {
    await fs.writeFile(resultFile, result)
    await fs.writeFile(executionFile, JSON.stringify({ ...exit, jobId: job.id,
      resultSha256: sha256(result), manifestSha256: sha256(manifest) }))
  }
  await fs.writeFile(manifestFile, manifest)
  await receipt(JSON.stringify(job))
  const inspect = () => inspectHarborResult({ manifestFile, resultFile, executionFile })
  assert.equal((await inspect()).officialHarnessEvaluated, true)
  await fs.appendFile(resultFile, '\n')
  assert.equal((await inspect()).officialHarnessEvaluated, false, 'same JSON with different captured bytes is not the same evidence')
  await receipt(JSON.stringify(job.trial_results))
  assert.equal((await inspect()).officialHarnessEvaluated, false, 'a trial export is not an upstream job receipt')
})
