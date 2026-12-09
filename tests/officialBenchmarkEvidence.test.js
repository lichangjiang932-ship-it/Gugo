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

test('SWE evaluation reads the invocation directory, not an old output-root report or changed predictions', async t => {
  const output = await fixtureDir(t)
  const predictionsPath = path.join(output, 'predictions.jsonl')
  const evaluate = (runHarness) => evaluateOfficialSweBenchRun({ output, predictionsPath, expectedIds: ids,
    datasetName: 'SWE-bench/SWE-bench_Verified', modelTag: 'gugo/test', pythonBin: 'python', evalWorkers: 1,
    timeoutMs: 10_000, runHarness })
  const success = { code: 0, timedOut: false, stdout: 'Resolved 100%', stderr: '' }
  const writeLegacy = (dir, args) => fs.writeFile(path.join(dir, `gugo__test.${args.at(-1)}.json`), JSON.stringify(sweReport))
  await fs.writeFile(predictionsPath, 'fixture predictions')
  const stale = await evaluate(async (_bin, args) => { await writeLegacy(output, args); return success })
  assert.equal(stale.status, 'invalid_evidence')
  const verified = await evaluate(async (_bin, args, { cwd }) => { await writeLegacy(cwd, args); return success })
  assert.equal(verified.resolveRate, 0.5)
  const changed = await evaluate(async (_bin, args, { cwd }) => {
    await writeLegacy(cwd, args)
    await fs.appendFile(predictionsPath, '\nchanged')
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
