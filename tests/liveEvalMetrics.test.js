import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aggregateLiveEval,
  liveEvalComparison,
  renderComparisonTable,
} from '../scripts/liveEvalMetrics.mjs'

function run(overrides = {}) {
  return {
    passed: true,
    durationMs: 1000,
    metrics: { toolCalls: 4, modelRequests: 2, approvalRequests: 0, falseCompletion: false },
    ...overrides,
  }
}

function result(id, runs, overrides = {}) {
  return {
    id,
    passed: runs.every((item) => item.passed === true),
    terminalType: 'turn.completed',
    runs,
    passedRuns: runs.filter((item) => item.passed === true).length,
    passRate: runs.filter((item) => item.passed === true).length / runs.length,
    ...overrides,
  }
}

test('planning rates count terminal turns including repairs and ignore unobserved runs', () => {
  const results = [
    { runs: [{ workCyclePlanning: 'triggered', repair: { workCyclePlanning: 'succeeded' } }] },
    { workCyclePlanning: 'skipped' }, {}, { workCyclePlanning: 'unknown' },
  ]
  assert.deepEqual(aggregateLiveEval({ results }).planningRates, {
    eligible: 3, triggered: 2, succeeded: 1, triggerRate: 2 / 3, successRate: 1 / 2,
  })
  for (const legacy of [[], [{}]]) {
    assert.deepEqual(aggregateLiveEval({ results: legacy }).planningRates, {
      eligible: 0, triggered: 0, succeeded: 0, triggerRate: null, successRate: null,
    })
  }
})

test('an empty report aggregates to zeros, not NaN', () => {
  const aggregate = aggregateLiveEval({ results: [] })
  assert.equal(aggregate.totalTasks, 0)
  assert.equal(aggregate.successRate, 0)
  assert.equal(aggregate.passAt1, 0)
  assert.equal(aggregate.passAtK, 0)
  assert.equal(aggregate.falseCompletionRate, 0)
  assert.equal(aggregate.meanDurationMs, 0)
})

test('success rate is strict (all repeats) while pass@1 and pass@k separate reliability from capability', () => {
  // Task A: 2/2 runs pass (strict pass). Task B: 1/2 runs pass (flaky, not strict).
  // Task C: 0/2 runs pass.
  const report = {
    results: [
      result('A', [run(), run()]),
      result('B', [run(), run({ passed: false })]),
      result('C', [run({ passed: false }), run({ passed: false })]),
    ],
  }
  const aggregate = aggregateLiveEval(report)
  assert.equal(aggregate.totalTasks, 3)
  assert.equal(aggregate.strictPassed, 1, 'only A is strict')
  assert.equal(aggregate.successRate, 1 / 3, 'strict success over all tasks')
  assert.equal(aggregate.totalRuns, 6)
  assert.equal(aggregate.passedRuns, 3, 'A:2 + B:1')
  assert.equal(aggregate.passAt1, 3 / 6, 'mean per-run pass rate')
  assert.equal(aggregate.passAtK, 2 / 3, 'A and B each had at least one pass')
})

test('false completion rate counts runs that claimed done but failed the verifier', () => {
  const report = {
    results: [
      result('A', [run(), run()]),
      result('B', [
        run({ metrics: { toolCalls: 1, modelRequests: 1, approvalRequests: 0, falseCompletion: true } }),
        run({ passed: false }),
      ]),
    ],
  }
  const aggregate = aggregateLiveEval(report)
  assert.equal(aggregate.totalRuns, 4)
  assert.equal(aggregate.falseCompletionRuns, 1)
  assert.equal(aggregate.falseCompletionRate, 1 / 4)
})

test('single-repetition runs and non-finite durations are handled', () => {
  const report = {
    results: [
      result('A', [run({ durationMs: 2000 })]),
      result('B', [run({ passed: false, durationMs: undefined })], { terminalType: 'turn.failed' }),
    ],
  }
  const aggregate = aggregateLiveEval(report)
  assert.equal(aggregate.totalRuns, 2)
  assert.equal(aggregate.passAt1, 0.5)
  assert.equal(aggregate.meanDurationMs, 2000, 'only the finite duration counts')
  assert.equal(aggregate.byTerminalType['turn.completed'], 1)
  assert.equal(aggregate.byTerminalType['turn.failed'], 1)
})

test('comparison shows measured reference levels and flags a changed fingerprint', () => {
  const baseline = {
    generatedAt: '2026-10-01T00:00:00Z',
    fingerprint: 'a'.repeat(64),
    results: [
      result('A', [run(), run()]),
      result('B', [run({ passed: false }), run({ passed: false })]),
    ],
  }
  const current = {
    generatedAt: '2026-10-09T00:00:00Z',
    fingerprint: 'b'.repeat(64),
    results: [
      result('A', [run(), run()]),
      result('B', [run(), run()]),
    ],
  }
  const comparison = liveEvalComparison(current, baseline)
  const successRow = comparison.rows.find((row) => row.metric.includes('success_rate'))
  assert.equal(successRow.before, 0.5)
  assert.equal(successRow.after, 1)
  assert.equal(successRow.delta, null)
  assert.equal(comparison.fixes.length, 0)
  assert.equal(comparison.fingerprintChanged, true)
  assert.equal(comparison.comparable, false)
})

test('comparison without evidence shows observations but no score or usage delta', () => {
  const baseline = { results: [result('A', [run({ passed: false })])] }
  const current = { results: [result('A', [run({ metrics: { promptTokens: 25 } })])] }
  const comparison = liveEvalComparison(current, baseline)
  assert.equal(comparison.status, 'not_comparable')
  assert.equal(comparison.comparable, false)
  assert.equal(comparison.rows.every((row) => row.delta === null), true)
  assert.deepEqual(comparison.rows.find((row) => row.metric === 'mean_prompt_tokens'), {
    metric: 'mean_prompt_tokens', unit: 'count', before: null, after: 25, delta: null,
  })
  assert.match(renderComparisonTable(comparison), /mean_prompt_tokens\s+—\s+25\s+—/u)
})

test('renderComparisonTable prints rates as percentages and a verdict line', () => {
  const comparison = liveEvalComparison(
    { results: [result('A', [run()])] },
    { results: [result('A', [run({ passed: false })])] },
  )
  const text = renderComparisonTable(comparison)
  assert.match(text, /success_rate/)
  assert.match(text, /100\.0%/)
  assert.match(text, /status: not_comparable.*reference only; no deltas/u)
})

test('aggregateLiveEval computes cacheHitRate, toolFailureRate, wire churn, and token/TTFT means', () => {
  const report = {
    results: [
      result('A', [
        run({
          durationMs: 1200,
          metrics: {
            toolCalls: 4,
            toolFailures: 1,
            modelRequests: 2,
            approvalRequests: 0,
            wirePrefixChanges: 1,
            wireToolSchemaChanges: 0,
            promptTokens: 1000,
            completionTokens: 200,
            cacheHitTokens: 800,
            firstTokenMs: 320,
            falseCompletion: false,
          },
        }),
        run({
          durationMs: 800,
          metrics: {
            toolCalls: 6,
            toolFailures: 0,
            modelRequests: 2,
            approvalRequests: 0,
            wirePrefixChanges: 0,
            wireToolSchemaChanges: 1,
            promptTokens: 3000,
            completionTokens: 400,
            cacheHitTokens: 2400,
            firstTokenMs: 280,
            falseCompletion: false,
          },
        }),
      ]),
    ],
  }
  const aggregate = aggregateLiveEval(report)
  assert.equal(aggregate.toolFailureRate, 0.1)
  assert.equal(aggregate.cacheMeasuredRuns, 2)
  assert.equal(aggregate.cacheHitRate, 0.8)
  assert.equal(aggregate.totalWirePrefixChanges, 1)
  assert.equal(aggregate.totalWireToolSchemaChanges, 1)
  assert.equal(aggregate.meanPromptTokens, 2000)
  assert.equal(aggregate.meanCompletionTokens, 300)
  assert.equal(aggregate.meanFirstTokenMs, 300)

  const comparison = liveEvalComparison(report, { results: [result('A', [run()])] })
  const cacheRow = comparison.rows.find((row) => row.metric === 'cache_hit_rate')
  const toolFailRow = comparison.rows.find((row) => row.metric === 'tool_failure_rate')
  const prefixRow = comparison.rows.find((row) => row.metric === 'wire_prefix_changes')
  assert.equal(cacheRow.after, 0.8)
  assert.equal(toolFailRow.after, 0.1)
  assert.equal(prefixRow.after, 1)
})

test('aggregateLiveEval separates behavior success from doc-wording-only failures', () => {
  const report = {
    results: [
      result('code-and-doc-pass', [run({ passed: true, behaviorPassed: true, docWordingPassed: true })], {
        behaviorPassed: true,
        docWordingPassed: true,
      }),
      result('doc-wording-only-fail', [run({ passed: false, behaviorPassed: true, docWordingPassed: false })], {
        passed: false,
        behaviorPassed: true,
        docWordingPassed: false,
      }),
      result('behavior-fail', [run({ passed: false, behaviorPassed: false, docWordingPassed: true })], {
        passed: false,
        behaviorPassed: false,
        docWordingPassed: true,
      }),
    ],
  }
  const aggregate = aggregateLiveEval(report)
  assert.equal(aggregate.strictPassed, 1)
  assert.equal(aggregate.behaviorStrictPassed, 2)
  assert.equal(aggregate.docWordingOnlyFailures, 1)
  assert.equal(aggregate.successRate, 1 / 3)
  assert.equal(aggregate.behaviorSuccessRate, 2 / 3)
  assert.equal(aggregate.behaviorPassAt1, 2 / 3)
  assert.equal(aggregate.behaviorPassAtK, 2 / 3)

  const comparison = liveEvalComparison(report, { results: [result('legacy', [run()])] })
  const behaviorRow = comparison.rows.find((row) => row.metric === 'behavior_success_rate')
  const docOnlyRow = comparison.rows.find((row) => row.metric === 'doc_wording_only_failures')
  assert.equal(behaviorRow.before, null)
  assert.equal(behaviorRow.after, Number((2 / 3).toFixed(4)))
  assert.equal(docOnlyRow.before, null)
  assert.equal(docOnlyRow.after, 1)
})
