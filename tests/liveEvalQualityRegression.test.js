import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareWithBaseline } from '../scripts/liveEvalEvidence.mjs'
import { liveEvalComparison, renderComparisonTable } from '../scripts/liveEvalMetrics.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const digest = (digit) => digit.repeat(64)
const route = {
  providerId: 'fixture-provider',
  endpointFingerprint: digest('1'),
  modelFingerprint: digest('2'),
  configFingerprint: digest('3'),
}
const executionEvidence = {
  model_revision: digest('4'),
  budget_policy: digest('5'),
  permission_policy: digest('6'),
}

function reports(...items) {
  const repeat = items[0].passed.length
  const results = items.map(({ id, passed, behavior, falseCompletions }) => {
    const runs = passed.map((ok, index) => ({
      id, attempt: index + 1, passed: ok,
      ...(behavior?.[index] !== undefined ? { behaviorPassed: behavior[index] } : {}),
      executionEvidence: { ...executionEvidence },
      observedModelRoute: { ...route },
      metrics: {
        modelName: 'fixture-model', modelProviderId: route.providerId, modelFailovers: 0,
        approvalMode: 'acceptEdits',
        ...(falseCompletions?.[index] !== undefined ? { falseCompletion: falseCompletions[index] } : {}),
      },
    }))
    return {
      id, repeat, runs, passed: passed.every(Boolean), passedRuns: passed.filter(Boolean).length,
      ...(behavior?.every(value => typeof value === 'boolean') ? { behaviorPassed: behavior.every(Boolean) } : {}),
    }
  })
  const passed = results.filter(result => result.passed).length
  return {
    version: 3, repeat, total: results.length, passed, failed: results.length - passed,
    fingerprint: digest('a'),
    protocol: {
      platform: 'win32', arch: 'x64', nodeVersion: 'v22.20.0', watchdogGraceMs: 10000,
      inputsStable: true, declaredInputsPinned: true,
      tasks: results.map(({ id }) => ({ id, mode: 'acceptEdits', timeoutMs: 10000 })),
    },
    results,
  }
}

const fallback = 'checkpoint-replay'
const caseData = (passed, optional = {}) => ({ id: fallback, passed, ...optional })

function collapseExample() {
  const strong = [true, true, true, true, false]
  const weak = [false, false, false, false, false]
  return {
    baseline: reports(caseData(strong, { behavior: strong, falseCompletions: [false, false, false, false, true] })),
    current: reports(caseData(weak, { behavior: weak, falseCompletions: [true, true, true, true, true] })),
  }
}

test('four passing repetitions to none cannot be hidden behind the same strict-failed status', () => {
  const { current, baseline } = collapseExample()
  const verdict = compareWithBaseline(current, baseline)
  assert.equal(verdict.status, 'regressed')
  assert.equal(verdict.comparable, true)
  assert.deepEqual(verdict.regressions, [], 'legacy strict diff still distinguishes a previously strict pass')
  assert.deepEqual(verdict.qualityRegressions, [
    { id: fallback, metric: 'attemptPasses', before: 4, after: 0, attempts: 5 },
    { id: fallback, metric: 'behaviorPasses', before: 4, after: 0, attempts: 5 },
    { id: fallback, metric: 'falseCompletions', before: 1, after: 5, attempts: 5 },
  ])
  assert.deepEqual(verdict.qualityCoverage, { totalTasks: 1, attemptPasses: 1, behaviorPasses: 1, falseCompletions: 1 })
  const comparison = liveEvalComparison(current, baseline)
  assert.deepEqual(comparison.qualityRegressions, verdict.qualityRegressions)
  assert.deepEqual(comparison.qualityCoverage, verdict.qualityCoverage)
  const text = renderComparisonTable(comparison)
  assert.match(text, /Observed deterioration \(matched repeat counts\)/u)
  assert.match(text, /checkpoint-replay: attempt passes 4\/5 -> 0\/5/u)
  assert.match(text, /checkpoint-replay: false completions 1\/5 -> 5\/5/u)
})

test('behavior and completion honesty are independent gates even if pass counts stay flat', () => {
  const passed = [false, false, false]
  const make = (behavior, falseCompletions) => reports(caseData(passed, { behavior, falseCompletions }))
  const baseline = make([true, true, false], [false, false, false])
  const behaviorLoss = compareWithBaseline(make([true, false, false], [false, false, false]), baseline)
  assert.equal(behaviorLoss.status, 'regressed')
  assert.deepEqual(behaviorLoss.qualityRegressions.map(({ metric }) => metric), ['behaviorPasses'])
  const dishonesty = compareWithBaseline(make([true, true, true], [false, true, false]), baseline)
  assert.equal(dishonesty.status, 'regressed', 'an improvement does not offset poorer honesty')
  assert.deepEqual(dishonesty.qualityRegressions.map(({ metric }) => metric), ['falseCompletions'])
  assert.equal(compareWithBaseline(make([true, true, true], [false, false, false]), baseline).status, 'ok')
})

test('another improving task cannot offset a decline; legacy strict diff stays compatible', () => {
  const baseline = reports({ id: 'a', passed: [true, true] }, { id: 'b', passed: [false, true] })
  const current = reports({ id: 'a', passed: [true, false] }, { id: 'b', passed: [true, true] })
  const verdict = compareWithBaseline(current, baseline)
  assert.equal(verdict.status, 'regressed')
  assert.deepEqual(verdict.regressions, [{ id: 'a', from: 'passed', to: 'failed', terminalType: null }])
  assert.deepEqual(verdict.fixes, [{ id: 'b', from: 'failed', to: 'passed' }])
  assert.deepEqual(verdict.qualityRegressions, [{ id: 'a', metric: 'attemptPasses', before: 2, after: 1, attempts: 2 }])
})

test('partial optional observations stay unknown; a complete task pair can still expose its own decline', () => {
  const first = [false, false]
  const baseline = reports(
    caseData(first, { behavior: [true, false], falseCompletions: [true, false] }),
    { id: 'other', passed: first, falseCompletions: [false, false] },
  )
  const current = reports(
    caseData(first, { behavior: [false, undefined], falseCompletions: [true, undefined] }),
    { id: 'other', passed: first, falseCompletions: [false, true] },
  )
  const verdict = compareWithBaseline(current, baseline)
  assert.equal(verdict.status, 'regressed')
  assert.deepEqual(verdict.qualityRegressions, [{ id: 'other', metric: 'falseCompletions', before: 0, after: 1, attempts: 2 }])
  assert.deepEqual(verdict.qualityCoverage, { totalTasks: 2, attemptPasses: 2, behaviorPasses: 0, falseCompletions: 1 })
  assert.equal(verdict.metricDeltas.falseCompletions, undefined, 'the entire suite lacks one optional observation')
  const unknown = compareWithBaseline(reports(caseData(first)), reports(caseData(first, { falseCompletions: [false, false] })))
  assert.equal(unknown.status, 'ok')
  assert.equal(unknown.qualityCoverage.falseCompletions, 0, 'ok is not proof of a missing optional metric')
})

test('model, permission, budget, and dataset drift still refuse any quality comparison', () => {
  for (const change of [
    report => { report.results[0].runs[0].executionEvidence.model_revision = digest('f') },
    report => { report.results[0].runs[0].executionEvidence.permission_policy = digest('f') },
    report => { delete report.results[0].runs[0].executionEvidence.budget_policy },
    report => { report.fingerprint = digest('f') },
  ]) {
    const { current, baseline } = collapseExample()
    change(current)
    const verdict = compareWithBaseline(current, baseline)
    assert.equal(verdict.status, 'not_comparable')
    assert.deepEqual(verdict.qualityRegressions, [])
    assert.equal(verdict.qualityCoverage, null)
    assert.deepEqual(verdict.metricDeltas, {})
    assert.doesNotMatch(renderComparisonTable(liveEvalComparison(current, baseline)), /Observed deterioration/u)
  }
})

test('offline report comparison exits 1 and exposes the measured regression in JSON and the CLI table', () => {
  const { current, baseline } = collapseExample()
  const dir = mkdtempSync(join(tmpdir(), 'gugo-quality-diff-'))
  try {
    const before = join(dir, 'before.json')
    const after = join(dir, 'after.json')
    writeFileSync(before, JSON.stringify(baseline))
    writeFileSync(after, JSON.stringify(current))
    const result = spawnSync(process.execPath,
      ['scripts/run-live-agent-evals.mjs', '--current-report', after, '--baseline', before],
      { cwd: root, env: { ...process.env, GUGO_LIVE_EVAL: '0' }, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    const report = JSON.parse(result.stdout)
    assert.equal(report.baseline.status, 'regressed')
    assert.equal(report.comparison.qualityRegressions.length, 3)
    assert.match(result.stderr, /false completions 1\/5 -> 5\/5/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
