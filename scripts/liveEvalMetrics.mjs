/**
 * Suite-level metrics and a "current vs baseline" comparison for live agent
 * evals. Pure functions over report objects so they can be unit-tested without
 * invoking a real model.
 *
 * The live runner already records per-task results (`passed`, `passedRuns`,
 * `passRate`, `runs[]`) and a baseline diff. What it did not expose is the
 * single "how good is the agent" number and its movement over time — success
 * rate, pass@1 / pass@k, and the false-completion rate. Those are what let a
 * change be judged instead of assumed.
 */

const EMPTY_AGGREGATE = Object.freeze({
  totalTasks: 0,
  strictPassed: 0,
  anyPassed: 0,
  behaviorStrictPassed: 0,
  behaviorAnyPassed: 0,
  totalRuns: 0,
  passedRuns: 0,
  behaviorPassedRuns: 0,
  docWordingOnlyFailures: 0,
  falseCompletionRuns: 0,
  successRate: 0,
  behaviorSuccessRate: 0,
  passAt1: 0,
  behaviorPassAt1: 0,
  passAtK: 0,
  behaviorPassAtK: 0,
  falseCompletionRate: 0,
  toolFailureRate: 0,
  cacheHitRate: 0,
  cacheMeasuredRuns: 0,
  totalWirePrefixChanges: 0,
  totalWireToolSchemaChanges: 0,
  meanDurationMs: 0,
  meanFirstTokenMs: 0,
  meanToolCalls: 0,
  meanModelRequests: 0,
  meanApprovalRequests: 0,
  meanPromptTokens: 0,
  meanCompletionTokens: 0,
  byTerminalType: Object.freeze({}),
})

function safeRate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 0
}

function mean(values) {
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
}

/**
 * Reduce a live-eval report to suite-level rates.
 *
 * - `successRate` (strict): the share of tasks where every repetition passed.
 *   This is the headline — a flaky run cannot be certified by one lucky pass.
 * - `passAt1`: the share of individual runs that passed (mean pass rate).
 * - `passAtK`: the share of tasks with at least one passing run (capability
 *   ceiling — the agent *can* do it, even if not reliably).
 * - `falseCompletionRate`: runs that claimed `turn.completed` yet failed the
 *   verifier — a first-class honesty metric, not a raw count.
 */
export function aggregateLiveEval(report) {
  const results = Array.isArray(report?.results) ? report.results : []
  if (results.length === 0) return { ...EMPTY_AGGREGATE, byTerminalType: {} }

  let strictPassed = 0
  let anyPassed = 0
  let behaviorStrictPassed = 0
  let behaviorAnyPassed = 0
  let totalRuns = 0
  let passedRuns = 0
  let behaviorPassedRuns = 0
  let docWordingOnlyFailures = 0
  let falseCompletionRuns = 0
  let totalToolCalls = 0
  let totalToolFailures = 0
  let totalWirePrefixChanges = 0
  let totalWireToolSchemaChanges = 0
  let totalCacheHitTokens = 0
  let totalCacheMeasuredPromptTokens = 0
  let cacheMeasuredRuns = 0
  const durations = []
  const firstTokenMs = []
  const toolCalls = []
  const modelRequests = []
  const approvalRequests = []
  const promptTokens = []
  const completionTokens = []
  const byTerminalType = {}

  for (const result of results) {
    const runs = Array.isArray(result?.runs) && result.runs.length > 0 ? result.runs : [result]
    const runPassed = runs.filter((run) => run?.passed === true).length
    const runBehaviorPassedCount = runs.filter((run) => (
      run?.behaviorPassed === undefined ? run?.passed === true : run.behaviorPassed === true
    )).length
    const resultBehaviorPassed = result?.behaviorPassed === undefined
      ? result?.passed === true
      : result.behaviorPassed === true
    totalRuns += runs.length
    passedRuns += runPassed
    behaviorPassedRuns += runBehaviorPassedCount
    if (result?.passed === true) strictPassed += 1
    if (runPassed > 0) anyPassed += 1
    if (resultBehaviorPassed) behaviorStrictPassed += 1
    if (runBehaviorPassedCount > 0) behaviorAnyPassed += 1
    for (const run of runs) {
      const runBehaviorPassed = run?.behaviorPassed === undefined ? run?.passed === true : run.behaviorPassed === true
      if (runBehaviorPassed && run?.passed !== true) docWordingOnlyFailures += 1
      if (run?.metrics?.falseCompletion === true) falseCompletionRuns += 1
      if (Number.isFinite(Number(run?.durationMs))) durations.push(Number(run.durationMs))
      const metrics = run?.metrics || {}
      const calls = Number(metrics.toolCalls) || 0
      toolCalls.push(calls)
      totalToolCalls += calls
      totalToolFailures += Number(metrics.toolFailures) || 0
      totalWirePrefixChanges += Number(metrics.wirePrefixChanges) || 0
      totalWireToolSchemaChanges += Number(metrics.wireToolSchemaChanges) || 0
      modelRequests.push(Number(metrics.modelRequests) || 0)
      approvalRequests.push(Number(metrics.approvalRequests) || 0)
      if (Number.isFinite(Number(metrics.firstTokenMs))) firstTokenMs.push(Number(metrics.firstTokenMs))
      const usagePrompt = metrics.promptTokens ?? metrics.usage?.promptTokens
      const usageCompletion = metrics.completionTokens ?? metrics.usage?.completionTokens
      const usageCacheHit = metrics.cacheHitTokens ?? metrics.usage?.cacheHitTokens
      if (usagePrompt !== null && usagePrompt !== undefined && Number.isFinite(Number(usagePrompt))) {
        promptTokens.push(Number(usagePrompt))
        if (usageCacheHit !== null && usageCacheHit !== undefined && Number.isFinite(Number(usageCacheHit))) {
          cacheMeasuredRuns += 1
          totalCacheMeasuredPromptTokens += Number(usagePrompt)
          totalCacheHitTokens += Number(usageCacheHit)
        }
      }
      if (usageCompletion !== null && usageCompletion !== undefined && Number.isFinite(Number(usageCompletion))) {
        completionTokens.push(Number(usageCompletion))
      }
      const terminal = String(result?.terminalType || 'unknown')
      byTerminalType[terminal] = (byTerminalType[terminal] || 0) + 1
    }
  }

  return {
    totalTasks: results.length,
    strictPassed,
    anyPassed,
    behaviorStrictPassed,
    behaviorAnyPassed,
    totalRuns,
    passedRuns,
    behaviorPassedRuns,
    docWordingOnlyFailures,
    falseCompletionRuns,
    successRate: safeRate(strictPassed, results.length),
    behaviorSuccessRate: safeRate(behaviorStrictPassed, results.length),
    passAt1: safeRate(passedRuns, totalRuns),
    behaviorPassAt1: safeRate(behaviorPassedRuns, totalRuns),
    passAtK: safeRate(anyPassed, results.length),
    behaviorPassAtK: safeRate(behaviorAnyPassed, results.length),
    falseCompletionRate: safeRate(falseCompletionRuns, totalRuns),
    toolFailureRate: safeRate(totalToolFailures, totalToolCalls),
    cacheHitRate: safeRate(totalCacheHitTokens, totalCacheMeasuredPromptTokens),
    cacheMeasuredRuns,
    totalWirePrefixChanges,
    totalWireToolSchemaChanges,
    meanDurationMs: Math.round(mean(durations)),
    meanFirstTokenMs: Math.round(mean(firstTokenMs)),
    meanToolCalls: Number(mean(toolCalls).toFixed(2)),
    meanModelRequests: Number(mean(modelRequests).toFixed(2)),
    meanApprovalRequests: Number(mean(approvalRequests).toFixed(2)),
    meanPromptTokens: Math.round(mean(promptTokens)),
    meanCompletionTokens: Math.round(mean(completionTokens)),
    byTerminalType,
  }
}

function roundRate(value) {
  return Number((Number(value) || 0).toFixed(4))
}

function rateRow(metric, before, after) {
  return {
    metric,
    unit: 'rate',
    before: roundRate(before),
    after: roundRate(after),
    delta: roundRate(Number(after) - Number(before)),
  }
}

function numberRow(metric, before, after, unit = 'count') {
  const beforeValue = Number(before) || 0
  const afterValue = Number(after) || 0
  return { metric, unit, before: beforeValue, after: afterValue, delta: Number((afterValue - beforeValue).toFixed(2)) }
}

/**
 * Compare two aggregated reports as a small table.
 *
 * `compareResult` (from `compareWithBaseline`) supplies the verdict and the
 * regression/fix lists; this adds the rate movement a reader actually scans.
 * A fingerprint change keeps the verdict `not_comparable` and is flagged here
 * too so a stale baseline can never be read as a clean win.
 */
export function liveEvalComparison(current, baseline, compareResult = null) {
  const after = aggregateLiveEval(current)
  const before = aggregateLiveEval(baseline)
  const rows = [
    rateRow('success_rate (strict)', before.successRate, after.successRate),
    rateRow('behavior_success_rate', before.behaviorSuccessRate, after.behaviorSuccessRate),
    rateRow('pass@1', before.passAt1, after.passAt1),
    rateRow('pass@k (≥1)', before.passAtK, after.passAtK),
    rateRow('false_completion_rate', before.falseCompletionRate, after.falseCompletionRate),
    numberRow('doc_wording_only_failures', before.docWordingOnlyFailures, after.docWordingOnlyFailures),
    rateRow('tool_failure_rate', before.toolFailureRate, after.toolFailureRate),
    rateRow('cache_hit_rate', before.cacheHitRate, after.cacheHitRate),
    numberRow('tasks', before.totalTasks, after.totalTasks),
    numberRow('mean_tool_calls', before.meanToolCalls, after.meanToolCalls),
    numberRow('wire_prefix_changes', before.totalWirePrefixChanges, after.totalWirePrefixChanges),
    numberRow('mean_prompt_tokens', before.meanPromptTokens, after.meanPromptTokens),
    numberRow('mean_duration_ms', before.meanDurationMs, after.meanDurationMs),
  ]
  return {
    status: compareResult?.status || (after.successRate >= before.successRate ? 'ok' : 'regressed'),
    comparable: compareResult ? compareResult.comparable !== false : true,
    fingerprintChanged: compareResult ? compareResult.fingerprintChanged === true : false,
    baselineGeneratedAt: compareResult?.baselineGeneratedAt ?? baseline?.generatedAt ?? null,
    rows,
    regressions: compareResult?.regressions || [],
    fixes: compareResult?.fixes || [],
  }
}

function formatRate(value) {
  return `${(Number(value) * 100).toFixed(1)}%`
}

function formatCell(row, key) {
  const value = row[key]
  return row.unit === 'rate' ? formatRate(value) : String(value)
}

/**
 * Render the comparison as a plain-text table for CLI output. Kept dependency
 * free so the report can be printed in any environment.
 */
export function renderComparisonTable(comparison) {
  const header = ['metric', 'baseline', 'current', 'delta'].map((cell) => cell.padEnd(28)).join('  ')
  const lines = comparison.rows.map((row) => {
    const delta = row.unit === 'rate'
      ? formatRate(row.delta)
      : String(row.delta)
    return [
      row.metric.padEnd(28),
      formatCell(row, 'before').padEnd(8),
      formatCell(row, 'after').padEnd(8),
      delta,
    ].join('  ')
  })
  const verdict = [
    `status: ${comparison.status}`,
    comparison.fingerprintChanged ? 'warning: baseline fingerprint changed (not comparable)' : null,
    `regressions: ${comparison.regressions.length}`,
    `fixes: ${comparison.fixes.length}`,
  ].filter(Boolean).join('  |  ')
  return [header, '-'.repeat(header.length), ...lines, '', verdict].join('\n')
}
