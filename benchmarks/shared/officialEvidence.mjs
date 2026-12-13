// Trust boundary: adapters supply the artifact from the upstream evaluator and
// its execution result. A dataset label, local check, or successful exit alone
// is never evaluation evidence.
const admitted = new WeakSet()
const SCORED = new Set(['resolved', 'unresolved', 'empty_patch'])

function isExactSet(values, expected) {
  return Array.isArray(values) && values.length === expected.size
    && new Set(values).size === expected.size && values.every(id => expected.has(id))
}

function expectedSet(ids) {
  const set = new Set(Array.isArray(ids) ? ids : [])
  return set.size > 0 && set.size === ids.length
    && [...set].every(id => typeof id === 'string' && id.length > 0) ? set : null
}

function executionFailure(execution) {
  if (execution?.timedOut === true) return 'harness_timeout'
  return execution?.exitCode !== 0 || execution?.timedOut !== false ? 'harness_exit_unconfirmed' : null
}

function result(harness, ids, status, reason, classifications = new Map(), source = {}) {
  const outcomes = [...ids].map(instanceId => Object.freeze({ instanceId, outcome: classifications.get(instanceId) || 'unreported' }))
  const counts = Object.freeze(Object.fromEntries([...new Set(outcomes.map(row => row.outcome))]
    .map(outcome => [outcome, outcomes.filter(row => row.outcome === outcome).length])))
  const resolved = counts.resolved || 0
  const evidence = Object.freeze({ harness, status, reason, source: Object.freeze({ ...source }),
    selectedCount: ids.size, resolved, scored: outcomes.filter(row => SCORED.has(row.outcome)).length,
    resolveRate: status === 'complete' ? resolved / ids.size : null,
    counts, outcomes: Object.freeze(outcomes),
  })
  admitted.add(evidence)
  return evidence
}

function initialFailure(harness, ids, execution, report, source) {
  const failure = executionFailure(execution)
  if (failure) return result(harness, ids, 'harness_failed', failure, undefined, source)
  if (!report) return result(harness, ids, 'invalid_evidence', 'missing_report', undefined, source)
  return null
}

const SWE_GROUPS = Object.freeze([
  ['resolved_ids', 'resolved'], ['unresolved_ids', 'unresolved'], ['empty_patch_ids', 'empty_patch'],
  ['error_ids', 'evaluation_error'],
])

function sweIds(report, field, acceptsId, { optional = false } = {}) {
  const entries = report[field] === undefined && optional ? [] : report[field]
  const count = report[field.replace(/_ids$/u, '_instances')]
  if (!Array.isArray(entries) || new Set(entries).size !== entries.length
      || !entries.every(acceptsId) || (count !== undefined && count !== entries.length)) {
    throw new Error('invalid_instance_ids')
  }
  return entries
}

function validateSweSubmission(report, ids) {
  if (report.submitted_instances !== ids.size || !isExactSet(report.submitted_ids, ids)) {
    throw new Error('selected_instances_mismatch')
  }
  // Upstream counts dataset entries without predictions as incomplete, not as selected outcomes.
  const incomplete = sweIds(report, 'incomplete_ids', id => typeof id === 'string' && id.length > 0 && !ids.has(id))
  if (report.total_instances !== ids.size + incomplete.length) throw new Error('inconsistent_total_instances')
}

function sweClassifications(report, ids) {
  validateSweSubmission(report, ids)
  const selected = id => ids.has(id)
  const classifications = new Map()
  for (const [field, outcome] of SWE_GROUPS) {
    for (const id of sweIds(report, field, selected)) {
      if (classifications.has(id)) throw new Error('conflicting_verdicts')
      classifications.set(id, outcome)
    }
  }
  const completed = new Set(sweIds(report, 'completed_ids', selected))
  for (const [id, outcome] of classifications) {
    if (['resolved', 'unresolved'].includes(outcome) && !completed.has(id)) throw new Error('inconsistent_completed_ids')
  }
  for (const id of completed) {
    if (!['resolved', 'unresolved', 'evaluation_error'].includes(classifications.get(id))) throw new Error('inconsistent_completed_ids')
  }
  for (const [field, outcome] of [['infra_failure_ids', 'infrastructure_error'], ['ambiguous_failure_ids', 'ambiguous_error']]) {
    for (const id of sweIds(report, field, selected, { optional: true })) {
      if (!['unresolved', 'evaluation_error'].includes(classifications.get(id))) throw new Error('conflicting_verdicts')
      classifications.set(id, outcome)
    }
  }
  return classifications
}

function classifiedResult(harness, ids, classifications, source) {
  const complete = [...ids].every(id => SCORED.has(classifications.get(id)))
  return result(harness, ids, complete ? 'complete' : 'partial', complete ? null : 'unscored_instances', classifications, source)
}

export function evaluateSweBenchEvidence({ expectedIds, report, execution, source = {} }) {
  const ids = expectedSet(expectedIds)
  const harness = 'swebench.harness.run_evaluation'
  if (!ids) return result(harness, [], 'invalid_evidence', 'invalid_selected_ids', undefined, source)
  const early = initialFailure(harness, ids, execution, report, source)
  if (early) return early
  try { return classifiedResult(harness, ids, sweClassifications(report, ids), source) } catch (error) {
    return result(harness, ids, 'invalid_evidence', error.message, undefined, source)
  }
}

function harborTrialOutcome(trial) {
  if (trial.exception_info || (Array.isArray(trial.step_results) && trial.step_results.some(step => step?.exception_info))) return 'evaluation_error'
  if (!Number.isFinite(Date.parse(trial.finished_at))) return 'unreported'
  const reward = trial.verifier_result?.rewards?.reward
  return reward === 1 ? 'resolved' : reward === 0 ? 'unresolved' : 'unreported'
}

export function evaluateHarborEvidence({ expectedIds, report, execution, runId, source = {} }) {
  const ids = expectedSet(expectedIds)
  const harness = 'harbor'
  if (!ids) return result(harness, [], 'invalid_evidence', 'invalid_selected_ids', undefined, source)
  const early = initialFailure(harness, ids, execution, report, source)
  if (early) return early
  if (typeof runId !== 'string' || !runId || report.id !== runId
      || report.n_total_trials !== ids.size || !Number.isFinite(Date.parse(report.finished_at))
      || !Array.isArray(report.trial_results)) {
    return result(harness, ids, 'invalid_evidence', 'job_binding_mismatch', undefined, source)
  }
  const classifications = new Map()
  const trialIds = new Set()
  for (const trial of report.trial_results) {
    if (!ids.has(trial?.task_name) || classifications.has(trial.task_name)
        || typeof trial.id !== 'string' || !trial.id || trialIds.has(trial.id)) {
      return result(harness, ids, 'invalid_evidence', 'duplicate_or_foreign_trial', undefined, source)
    }
    trialIds.add(trial.id)
    classifications.set(trial.task_name, harborTrialOutcome(trial))
  }
  return classifiedResult(harness, ids, classifications, source)
}

export function officialEvidenceForInstances(evidence, instances, scope) {
  const ids = expectedSet(instances.map(row => row?.instanceId || row?.id))
  if (!admitted.has(evidence) || !ids || scope === 'adapter_conformance_fixture'
      || !isExactSet(evidence.outcomes.map(row => row.instanceId), ids)) return null
  return evidence
}
