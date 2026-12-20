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

import { planningRates } from '../server/services/loop/workCycle.js'
import { normalizeOptionalUsageNumber } from '../shared/modelUsage.js'
import { compareWithBaseline, isCount } from './liveEvalEvidence.mjs'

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

function reportResults(report) {
  return Array.isArray(report?.results) ? report.results : []
}

function taskRuns(result) {
  return Array.isArray(result?.runs) && result.runs.length > 0 ? result.runs : [result]
}

function usageNumber(metrics, key) {
  return normalizeOptionalUsageNumber(metrics?.[key] ?? metrics?.usage?.[key])
}

function hasToolFailureSample(metrics) {
  return isCount(metrics?.toolCalls) && (metrics.toolFailures == null
    ? metrics.toolCalls === 0 : isCount(metrics.toolFailures) && metrics.toolFailures <= metrics.toolCalls)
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
  const results = reportResults(report)
  if (results.length === 0) return { ...EMPTY_AGGREGATE, byTerminalType: {}, planningRates: planningRates([]) }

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
  const byTerminalType = new Map()

  const planningTurns = []
  for (const result of results) {
    const runs = taskRuns(result)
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
      // A scoped repair starts a separate turn within the same attempt.
      if (run) planningTurns.push(run)
      if (run?.repair) planningTurns.push(run.repair)
      const runBehaviorPassed = run?.behaviorPassed === undefined ? run?.passed === true : run.behaviorPassed === true
      if (runBehaviorPassed && run?.passed !== true) docWordingOnlyFailures += 1
      if (run?.metrics?.falseCompletion === true) falseCompletionRuns += 1
      const duration = normalizeOptionalUsageNumber(run?.durationMs)
      if (duration !== null) durations.push(duration)
      const metrics = run?.metrics || {}
      if (isCount(metrics.toolCalls)) toolCalls.push(metrics.toolCalls)
      if (hasToolFailureSample(metrics)) {
        totalToolCalls += metrics.toolCalls
        totalToolFailures += metrics.toolFailures ?? 0
      }
      if (isCount(metrics.wirePrefixChanges)) totalWirePrefixChanges += metrics.wirePrefixChanges
      if (isCount(metrics.wireToolSchemaChanges)) totalWireToolSchemaChanges += metrics.wireToolSchemaChanges
      if (isCount(metrics.modelRequests)) modelRequests.push(metrics.modelRequests)
      if (isCount(metrics.approvalRequests)) approvalRequests.push(metrics.approvalRequests)
      const firstSignal = normalizeOptionalUsageNumber(metrics.firstTokenMs)
      if (firstSignal !== null) firstTokenMs.push(firstSignal)
      const usagePrompt = usageNumber(metrics, 'promptTokens')
      const usageCompletion = usageNumber(metrics, 'completionTokens')
      const usageCacheHit = usageNumber(metrics, 'cacheHitTokens')
      if (usagePrompt !== null) {
        promptTokens.push(usagePrompt)
        if (usageCacheHit !== null && usageCacheHit <= usagePrompt) {
          cacheMeasuredRuns += 1
          totalCacheMeasuredPromptTokens += usagePrompt
          totalCacheHitTokens += usageCacheHit
        }
      }
      if (usageCompletion !== null) completionTokens.push(usageCompletion)
      const terminal = String(run?.terminalType ?? result?.terminalType ?? 'unknown')
      byTerminalType.set(terminal, (byTerminalType.get(terminal) || 0) + 1)
    }
  }

  return {
    planningRates: planningRates(planningTurns),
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
    byTerminalType: Object.fromEntries(byTerminalType),
  }
}

function measuredSummary(report) {
  const summary = aggregateLiveEval(report)
  const results = reportResults(report)
  const runs = results.flatMap(taskRuns)
  const everyRun = (predicate) => runs.length > 0 && runs.every(predicate)
  const hasOutcome = results.length > 0 && results.every((task) => typeof task?.passed === 'boolean')
    && everyRun((run) => typeof run?.passed === 'boolean')
  const hasBehavior = everyRun((run) => typeof run?.behaviorPassed === 'boolean' && !(run.passed === true && !run.behaviorPassed))
    && results.every((task) => task?.behaviorPassed === taskRuns(task).every((run) => run.behaviorPassed === true))
  return {
    successRate: hasOutcome ? summary.successRate : null,
    behaviorSuccessRate: hasBehavior ? summary.behaviorSuccessRate : null,
    passAt1: hasOutcome ? summary.passAt1 : null,
    passAtK: hasOutcome ? summary.passAtK : null,
    falseCompletionRate: everyRun((run) => typeof run?.metrics?.falseCompletion === 'boolean') ? summary.falseCompletionRate : null,
    docWordingOnlyFailures: hasOutcome && hasBehavior ? summary.docWordingOnlyFailures : null,
    toolFailureRate: everyRun((run) => hasToolFailureSample(run?.metrics))
      && runs.some((run) => run.metrics.toolCalls > 0) ? summary.toolFailureRate : null,
    cacheHitRate: runs.length > 0 && summary.cacheMeasuredRuns === runs.length
      && runs.some((run) => usageNumber(run?.metrics, 'promptTokens') > 0) ? summary.cacheHitRate : null,
    totalTasks: Array.isArray(report?.results) ? summary.totalTasks : null,
    meanToolCalls: everyRun((run) => isCount(run?.metrics?.toolCalls)) ? summary.meanToolCalls : null,
    totalWirePrefixChanges: everyRun((run) => isCount(run?.metrics?.wirePrefixChanges)) ? summary.totalWirePrefixChanges : null,
    meanPromptTokens: everyRun((run) => usageNumber(run?.metrics, 'promptTokens') !== null) ? summary.meanPromptTokens : null,
    meanDurationMs: everyRun((run) => normalizeOptionalUsageNumber(run?.durationMs) !== null) ? summary.meanDurationMs : null,
  }
}

const COMPARISON_ROWS = [
  ['success_rate (strict)', 'successRate', 'rate'],
  ['behavior_success_rate', 'behaviorSuccessRate', 'rate'],
  ['pass@1', 'passAt1', 'rate'],
  ['pass@k (≥1)', 'passAtK', 'rate'],
  ['false_completion_rate', 'falseCompletionRate', 'rate'],
  ['doc_wording_only_failures', 'docWordingOnlyFailures', 'count'],
  ['tool_failure_rate', 'toolFailureRate', 'rate'],
  ['cache_hit_rate', 'cacheHitRate', 'rate'],
  ['tasks', 'totalTasks', 'count'],
  ['mean_tool_calls', 'meanToolCalls', 'count'],
  ['wire_prefix_changes', 'totalWirePrefixChanges', 'count'],
  ['mean_prompt_tokens', 'meanPromptTokens', 'count'],
  ['mean_duration_ms', 'meanDurationMs', 'count'],
]

/** Reference values may be displayed side by side, but only measured pairs get deltas. */
export function liveEvalComparison(current, baseline) {
  const verdict = compareWithBaseline(current, baseline)
  const after = measuredSummary(current)
  const before = measuredSummary(baseline)
  const rows = COMPARISON_ROWS.map(([metric, key, unit]) => {
    const precision = unit === 'rate' ? 4 : 2
    const rounded = (value) => Number.isFinite(value) ? Number(value.toFixed(precision)) : null
    const change = verdict.comparable && Number.isFinite(before[key]) && Number.isFinite(after[key])
      ? rounded(after[key] - before[key]) : null
    return { metric, unit, before: rounded(before[key]), after: rounded(after[key]), delta: change }
  })
  const {
    status, comparable, reasons, fingerprintChanged, baselineGeneratedAt, regressions, fixes,
    qualityRegressions, qualityCoverage,
  } = verdict
  return { status, comparable, reasons, fingerprintChanged, baselineGeneratedAt, rows, regressions, fixes,
    qualityRegressions, qualityCoverage }
}

function formatCell(row, key) {
  const value = row[key]
  if (!Number.isFinite(value)) return '—'
  if (row.unit !== 'rate') return String(value)
  return `${(value * 100).toFixed(1)}${key === 'delta' ? ' pp' : '%'}`
}

const QUALITY_LABELS = Object.freeze({
  attemptPasses: 'attempt passes',
  behaviorPasses: 'behavior passes',
  falseCompletions: 'false completions',
})

function qualityLines(comparison) {
  if (!comparison.comparable) return []
  const { qualityRegressions = [], qualityCoverage } = comparison
  const lines = qualityRegressions.length > 0
    ? ['', 'Observed deterioration (matched repeat counts):',
      ...qualityRegressions.map(({ id, metric, before, after, attempts }) =>
        '  ' + id + ': ' + QUALITY_LABELS[metric] + ' ' + before + '/' + attempts + ' -> ' + after + '/' + attempts)]
    : []
  if (qualityCoverage && (qualityCoverage.behaviorPasses < qualityCoverage.totalTasks
    || qualityCoverage.falseCompletions < qualityCoverage.totalTasks)) {
    lines.push('Optional measured task pairs: behavior ' + qualityCoverage.behaviorPasses + '/' + qualityCoverage.totalTasks
      + ', false completions ' + qualityCoverage.falseCompletions + '/' + qualityCoverage.totalTasks)
  }
  return lines
}

/**
 * Render the comparison as a plain-text table for CLI output. Kept dependency
 * free so the report can be printed in any environment.
 */
export function renderComparisonTable(comparison) {
  const header = ['metric', 'baseline', 'current', 'delta'].map((cell) => cell.padEnd(28)).join('  ')
  const lines = comparison.rows.map((row) => [
    row.metric.padEnd(28),
    formatCell(row, 'before').padEnd(8),
    formatCell(row, 'after').padEnd(8),
    comparison.comparable === true ? formatCell(row, 'delta') : '—',
  ].join('  '))
  const verdict = [
    `status: ${comparison.status}`,
    ...(comparison.comparable === true
      ? [`regressions: ${comparison.regressions.length}`, `fixes: ${comparison.fixes.length}`]
      : ['reference only; no deltas', ...(comparison.reasons || [])]),
  ].join('  |  ')
  return [header, '-'.repeat(header.length), ...lines, '', verdict, ...qualityLines(comparison)].join('\n')
}
