export const LIVE_EVAL_REPORT_VERSION = 3
export const LIVE_EVAL_MAX_REPEAT = 5
export const LIVE_EVAL_MAX_TASKS = 100
export const LIVE_EVAL_TASK_ID = /^[A-Za-z0-9._-]{1,100}$/u
export const LIVE_EVAL_MODES = new Set(['normal', 'acceptEdits', 'plan', 'bypass'])

const SHA256 = /^[a-f0-9]{64}$/u
const EXECUTION_DIMENSIONS = ['model_revision', 'budget_policy', 'permission_policy']

export const isSha256 = (value) => typeof value === 'string' && SHA256.test(value)
export const isCount = (value) => Number.isSafeInteger(value) && value >= 0
export const isLiveEvalRepeat = (value) => Number.isInteger(value) && value >= 1 && value <= LIVE_EVAL_MAX_REPEAT
const label = (value) => typeof value === 'string' && value.trim().length > 0

function indexTasks(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > LIVE_EVAL_MAX_TASKS) return null
  const byId = new Map()
  for (const item of items) {
    if (typeof item?.id !== 'string' || !LIVE_EVAL_TASK_ID.test(item.id) || byId.has(item.id)) return null
    byId.set(item.id, item)
  }
  return byId
}

function equalTaskSets(left, right) {
  return Boolean(left && right && left.size === right.size && [...left.keys()].every((id) => right.has(id)))
}

function localProtocol(report, tasks, reasons) {
  const { platform, arch, nodeVersion, watchdogGraceMs, tasks: plannedTasks } = report?.protocol || {}
  const plan = indexTasks(plannedTasks)
  if (report?.version !== LIVE_EVAL_REPORT_VERSION) reasons.add('report_version_unverified')
  if (report?.protocol?.inputsStable !== true) reasons.add('dataset_stability_unverified')
  if (report?.protocol?.declaredInputsPinned !== true) reasons.add('declared_inputs_unpinned')
  if (!equalTaskSets(tasks, plan)) reasons.add('task_coverage_unverified')
  if (![platform, arch, nodeVersion].every(label) || !isCount(watchdogGraceMs) || !plan
    || [...plan.values()].some(({ mode, timeoutMs }) => !LIVE_EVAL_MODES.has(mode) || !isCount(timeoutMs) || timeoutMs < 1000)) {
    reasons.add('run_protocol_unverified')
    return { plan, signature: null }
  }
  return { plan, signature: JSON.stringify([platform, arch, nodeVersion, watchdogGraceMs,
    [...plan.values()].map(({ id, mode, timeoutMs }) => [id, mode, timeoutMs])]) }
}

function inconsistentBehavior(task, runs) {
  if (runs.some((run) => run.passed && run.behaviorPassed === false)) return true
  return typeof task.behaviorPassed === 'boolean' && runs.every((run) => typeof run.behaviorPassed === 'boolean')
    && task.behaviorPassed !== runs.every((run) => run.behaviorPassed)
}

function taskAttempts(report, tasks, reasons) {
  if (!isLiveEvalRepeat(report?.repeat)) reasons.add('repeat_unverified')
  if (!tasks) return []
  const passed = [...tasks.values()].filter((item) => item.passed === true).length
  if (report.total !== tasks.size || report.passed !== passed || report.failed !== tasks.size - passed) {
    reasons.add('task_totals_invalid')
  }
  const attempts = []
  for (const task of tasks.values()) {
    const runs = Array.isArray(task.runs) && task.runs.length === report.repeat && isLiveEvalRepeat(report.repeat)
      ? Array.from(task.runs) : null
    if (!runs || task.repeat !== report.repeat
      || runs.some((run, index) => run?.id !== task.id || run.attempt !== index + 1 || typeof run.passed !== 'boolean')) {
      reasons.add('attempt_coverage_invalid')
      continue
    }
    const passedRuns = runs.filter((run) => run.passed).length
    if (task.passed !== (passedRuns === runs.length) || task.passedRuns !== passedRuns || inconsistentBehavior(task, runs)) {
      reasons.add('task_outcome_inconsistent')
    }
    attempts.push(...runs)
  }
  return attempts
}

function observedRoutes(attempts, plan, reasons) {
  const routes = new Set()
  if (!attempts.length) reasons.add('observed_model_route_unverified')
  for (const run of attempts) {
    const { approvalMode, modelName, modelProviderId, modelFailovers } = run.metrics || {}
    const route = run.observedModelRoute
    if (!plan?.has(run.id) || approvalMode !== plan.get(run.id).mode) reasons.add('approval_mode_unverified_or_changed')
    if (modelFailovers > 0) reasons.add('model_failover_observed')
    if (!label(modelName) || !label(modelProviderId) || !isCount(modelFailovers) || route?.providerId !== modelProviderId
      || ![route.endpointFingerprint, route.modelFingerprint, route.configFingerprint].every(isSha256)) {
      reasons.add('observed_model_route_unverified')
      continue
    }
    routes.add(JSON.stringify([modelName, modelProviderId, route.endpointFingerprint, route.modelFingerprint, route.configFingerprint]))
  }
  return routes
}

function compareExecutionEvidence(attempts, reasons) {
  // These digests are for trusted benchmark producers, not CLI assertions.
  // A local settings revision, requested alias or nominal permission mode is not this evidence.
  for (const dimension of EXECUTION_DIMENSIONS) {
    const values = attempts.map((run) => run.executionEvidence?.[dimension])
    if (!values.length || values.some((value) => !isSha256(value))) reasons.add(`${dimension}_unverified`)
    if (new Set(values.filter(isSha256)).size > 1) reasons.add(`${dimension}_changed`)
  }
}

function diffTaskOutcomes(current, baseline) {
  const regressions = []
  const fixes = []
  for (const [id, result] of current) {
    const before = baseline.get(id)
    if (before.passed && !result.passed) {
      regressions.push({ id, from: 'passed', to: 'failed', terminalType: result.terminalType || null })
    } else if (!before.passed && result.passed) {
      fixes.push({ id, from: 'failed', to: 'passed' })
    }
  }
  return { regressions, fixes }
}

const QUALITY_METRICS = Object.freeze([
  { metric: 'attemptPasses', read: (run) => run.passed, lessIsBetter: false },
  { metric: 'behaviorPasses', read: (run) => run.behaviorPassed, lessIsBetter: false },
  { metric: 'falseCompletions', read: (run) => run.metrics?.falseCompletion, lessIsBetter: true },
])

function measuredBooleanCount(runs, read) {
  const values = runs.map(read)
  return values.every(value => typeof value === 'boolean') ? values.filter(Boolean).length : null
}

// Counts are paired per task after provenance and repeat checks. Any one-run
// deterioration is observed evidence for a regression gate, not a statistical claim.
function diffMeasuredQuality(current, baseline) {
  const qualityRegressions = []
  const qualityCoverage = {
    totalTasks: current.size, attemptPasses: 0, behaviorPasses: 0, falseCompletions: 0,
  }
  for (const [id, result] of current) {
    const previous = baseline.get(id)
    for (const { metric, read, lessIsBetter } of QUALITY_METRICS) {
      const before = measuredBooleanCount(previous.runs, read)
      const after = measuredBooleanCount(result.runs, read)
      if (before === null || after === null) continue
      qualityCoverage[metric] += 1
      if (lessIsBetter ? after > before : after < before) {
        qualityRegressions.push({ id, metric, before, after, attempts: result.runs.length })
      }
    }
  }
  return { qualityRegressions, qualityCoverage }
}

const RUN_COUNTS = ['modelRequests', 'toolCalls', 'approvalRequests']

export function summarizeLiveEvalCounts(runs) {
  const counts = {}
  for (const key of RUN_COUNTS) {
    const values = runs.map((run) => run?.metrics?.[key])
    if (values.length > 0 && values.every(isCount)) counts[key] = values.reduce((sum, value) => sum + value, 0)
  }
  const completions = runs.map((run) => run?.metrics?.falseCompletion)
  if (completions.length > 0 && completions.every((value) => typeof value === 'boolean')) {
    counts.falseCompletions = completions.filter(Boolean).length
  }
  return counts
}

function diffCounts(current, baseline) {
  const before = summarizeLiveEvalCounts(baseline)
  const after = summarizeLiveEvalCounts(current)
  const deltas = {}
  for (const [key, value] of Object.entries(after)) {
    if (isCount(before[key]) && before[key] !== value) deltas[key] = { before: before[key], after: value, delta: value - before[key] }
  }
  return deltas
}

/** Compare trusted run reports; this checks consistency and coverage, not report authenticity. */
export function compareWithBaseline(current, baseline) {
  const reasons = new Set()
  const fingerprintsPresent = isSha256(current?.fingerprint) && isSha256(baseline?.fingerprint)
  const fingerprintChanged = fingerprintsPresent && current.fingerprint !== baseline.fingerprint
  if (!fingerprintsPresent) reasons.add('dataset_fingerprint_unavailable')
  if (fingerprintChanged) reasons.add('dataset_fingerprint_changed')
  const currentTasks = indexTasks(current?.results)
  const baselineTasks = indexTasks(baseline?.results)
  if (!currentTasks || !baselineTasks) reasons.add('task_results_invalid')
  else if (!equalTaskSets(currentTasks, baselineTasks)) reasons.add('task_set_changed')
  if (isLiveEvalRepeat(current?.repeat) && isLiveEvalRepeat(baseline?.repeat) && current.repeat !== baseline.repeat) reasons.add('repeat_changed')
  const after = localProtocol(current, currentTasks, reasons)
  const before = localProtocol(baseline, baselineTasks, reasons)
  if (after.signature && before.signature && after.signature !== before.signature) reasons.add('run_protocol_changed')
  const currentRuns = taskAttempts(current, currentTasks, reasons)
  const baselineRuns = taskAttempts(baseline, baselineTasks, reasons)
  const routes = new Set([...observedRoutes(currentRuns, after.plan, reasons), ...observedRoutes(baselineRuns, before.plan, reasons)])
  if (routes.size > 1) reasons.add('observed_model_route_changed')
  compareExecutionEvidence([...currentRuns, ...baselineRuns], reasons)
  const comparable = reasons.size === 0
  const changes = comparable ? diffTaskOutcomes(currentTasks, baselineTasks) : { regressions: [], fixes: [] }
  const quality = comparable ? diffMeasuredQuality(currentTasks, baselineTasks)
    : { qualityRegressions: [], qualityCoverage: null }
  const regressed = changes.regressions.length > 0 || quality.qualityRegressions.length > 0
  return {
    status: !comparable ? 'not_comparable' : regressed ? 'regressed' : 'ok',
    comparable, reasons: [...reasons], fingerprintChanged,
    baselineGeneratedAt: baseline?.generatedAt || null,
    baselinePassed: isCount(baseline?.passed) ? baseline.passed : null,
    ...changes,
    ...quality,
    metricDeltas: comparable ? diffCounts(currentRuns, baselineRuns) : {},
  }
}
