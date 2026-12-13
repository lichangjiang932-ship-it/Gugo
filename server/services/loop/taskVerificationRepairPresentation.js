import { normalizeMutationTarget } from './heuristics/mutationClassification.js'
import { redactSensitiveText } from '../../utils/toolCallHarness.js'
import { normalizeTurnLocale } from '../../../shared/turnLocale.js'
import { repairAction } from './taskWorkPolicy.js'

export const TASK_VERIFICATION_REPAIR_MARKER = '[TASK VERIFICATION REPAIR REQUIRED]'

function boundedPositiveInteger(value, fallback, maximum) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(maximum, parsed) : fallback
}

export function resolveTaskVerificationLimits(env = process.env) {
  return Object.freeze({
    maxFailures: boundedPositiveInteger(env.TASK_VERIFICATION_MAX_FAILURES, 3, 5),
    maxTerminalChecks: boundedPositiveInteger(env.TASK_VERIFICATION_MAX_TERMINAL_CHECKS, 9, 64),
  })
}

const TASK_VERIFICATION_LIMITS = resolveTaskVerificationLimits()
export const MAX_TASK_VERIFICATION_FAILURES = TASK_VERIFICATION_LIMITS.maxFailures
export const LIGHT_MODE_MAX_TASK_VERIFICATION_FAILURES = Math.max(MAX_TASK_VERIFICATION_FAILURES, 6)
export const MAX_TERMINAL_CHECKS = TASK_VERIFICATION_LIMITS.maxTerminalChecks

export function effectiveTaskVerificationMaxFailures(state) {
  const configured = Number(state?.maxFailures)
  return Number.isSafeInteger(configured) && configured > 0
    ? Math.min(10, configured)
    : MAX_TASK_VERIFICATION_FAILURES
}
const FAILURE_PENDING_REASON = 'verification_failed'
const STALE_SUCCESS_PENDING_REASON = 'mutation_after_success'
const GENERIC_VERIFICATION_DIAGNOSTICS = new Set([
  'The check passed before a later related mutation and must be rerun.',
  'The verification command returned a failing result.',
  'The verification environment did not produce a conclusive result.',
])

function pendingEntries(state) {
  return state?.pending instanceof Map ? [...state.pending.values()] : []
}

function indeterminateEntries(state) {
  const values = state?.indeterminate instanceof Map
    ? [...state.indeterminate.values()]
    : state?.lastIndeterminate ? [state.lastIndeterminate] : []
  return values.filter((value) => (
    value && typeof value === 'object' && String(value.kind || '').trim()
  ))
}

function verificationOverflowed(state) {
  return state?.verificationOverflowed === true
}

function normalizeEpoch(value) {
  const epoch = Math.floor(Number(value) || 0)
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : 0
}

function normalizePathList(value, limit = 16) {
  const paths = new Set()
  for (const candidate of Array.isArray(value) ? value : []) {
    const normalized = normalizeMutationTarget(candidate)
    if (!normalized) continue
    paths.add(normalized.slice(0, 2_000))
    if (paths.size >= limit) break
  }
  return [...paths]
}

function terminalVerificationCheck(entry, status, maxFailures = MAX_TASK_VERIFICATION_FAILURES) {
  const diagnostic = redactSensitiveText(String(entry?.message || '').trim()).slice(0, 1_200)
  return {
    status,
    kind: String(entry?.kind || '').trim(),
    cwd: String(entry?.cwd || '.').trim().slice(0, 1_000) || '.',
    commandScope: String(entry?.commandScope || entry?.tool || '').trim().slice(0, 1_000),
    coverage: entry?.coverage === 'targeted' ? 'targeted' : 'cwd',
    code: String(entry?.code || 'VERIFICATION_INDETERMINATE').trim().toUpperCase(),
    failures: Math.max(0, Math.min(
      maxFailures,
      Math.floor(Number(entry?.failures) || 0),
    )),
    requiredEpoch: normalizeEpoch(entry?.requiredEpoch),
    mutationTargets: normalizePathList(entry?.mutationTargets),
    ...(diagnostic && !GENERIC_VERIFICATION_DIAGNOSTICS.has(diagnostic)
      ? { diagnostic }
      : {}),
  }
}

export function hasPendingTaskVerificationRepair(state) {
  return pendingEntries(state).length > 0
    || indeterminateEntries(state).length > 0
    || verificationOverflowed(state)
}

export function taskVerificationRepairExhausted(state) {
  const limit = effectiveTaskVerificationMaxFailures(state)
  const pending = pendingEntries(state)
  return Number(state?.consecutiveFailures || 0) >= limit
    || pending.some((entry) => Number(entry?.failures || 0) >= limit)
}

export function taskVerificationRepairDetails(state) {
  const limit = effectiveTaskVerificationMaxFailures(state)
  const checks = []
  if (verificationOverflowed(state)) {
    checks.push(terminalVerificationCheck({
      kind: 'check',
      cwd: '.',
      commandScope: 'verification-state',
      code: 'TASK_VERIFICATION_STATE_OVERFLOW',
      requiredEpoch: Number(state?.mutationEpoch) || 0,
    }, 'indeterminate', limit))
  }
  checks.push(...pendingEntries(state).map((entry) => {
    const status = entry.reason === FAILURE_PENDING_REASON
      ? 'failed'
      : entry.reason === STALE_SUCCESS_PENDING_REASON ? 'stale' : 'rerun_required'
    return terminalVerificationCheck(entry, status, limit)
  }))
  for (const indeterminate of indeterminateEntries(state)) {
    checks.push(terminalVerificationCheck(indeterminate, 'indeterminate', limit))
  }
  if (checks.length === 0) return null
  return {
    version: 1,
    maxFailures: limit,
    consecutiveFailures: Math.max(0, Math.min(
      limit,
      Math.floor(Number(state?.consecutiveFailures) || 0),
    )),
    checks: checks.slice(0, MAX_TERMINAL_CHECKS),
  }
}

function repairInstruction(entry, limit) {
  const scope = `${entry.kind}@${entry.cwd} via ${entry.commandScope || entry.tool || 'project check'}`
  if (entry.reason !== FAILURE_PENDING_REASON) {
    return `${scope} has no verification result for mutation epoch ${entry.requiredEpoch}; rerun a check that covers this scope.`
  }
  const prefix = `${scope} remains pending after verification failure ${entry.failures}/${limit} [${entry.code}].`
  const action = repairAction(entry)
  if (action === 'rerun_check') return `${prefix} The implementation changed since this failure. Rerun this scope to test the change before making another speculative edit.`
  const location = entry.locations?.[0]
  const focus = location ? ` First diagnostic location (data): ${JSON.stringify({ path: location.path.slice(0, 300), line: location.line })}.` : ''
  const guidance = action === 'change_hypothesis'
    ? `The same symptom recurred ${entry.sameFailureCount} times. Test a different hypothesis: compare the caller and assertion with the changed implementation. Avoid repeating the unchanged command until you have new evidence.`
    : 'Read the preceding tool-role result for diagnostics, correct the implementation, and rerun a check that covers this scope.'
  return `${prefix} ${guidance}${focus}`
}

export function buildTaskVerificationRepairPrompt(state) {
  const pending = pendingEntries(state)
  const indeterminate = indeterminateEntries(state)
  const overflowed = verificationOverflowed(state)
  if (pending.length === 0 && indeterminate.length === 0 && !overflowed) return ''
  const failed = pending.filter(entry => repairAction(entry) !== 'rerun_check')
  const rerunOnly = pending.filter(entry => repairAction(entry) === 'rerun_check')
  const focus = [...failed, ...rerunOnly].slice(0, 5)
  const uncertain = indeterminate.slice(0, 3)
  const omitted = pending.length + indeterminate.length - focus.length - uncertain.length
  return [
    TASK_VERIFICATION_REPAIR_MARKER,
    pending.length === 0 && indeterminate.length > 0
      ? 'The latest project verification did not produce a conclusive result.'
      : pending.length === 0
        ? 'The verification state exceeded its bounded capacity and completion remains blocked.'
      : failed.length > 0
        ? `Post-mutation project verification is failing: ${failed.map((entry) => entry.kind).join(', ')}.`
        : `Related project verification must be rerun after the latest mutation: ${rerunOnly.map((entry) => entry.kind).join(', ')}.`,
    pending.length === 0 && indeterminate.length > 0
      ? 'Restore the required tool or execution environment, then rerun the same check scope before completing the task.'
      : pending.length === 0
        ? 'Run successful checks that cover every overflowed verification scope before completing the task.'
      : failed.length > 0
        ? 'Treat the exact tool output as actionable feedback. Inspect the failing assertion or diagnostic, correct the implementation with the available tools, then rerun every pending check.'
        : 'The latest related change invalidated earlier verification evidence. Rerun every pending check before completing the task.',
    indeterminate.length > 0
      ? 'At least one check did not produce a conclusive project verdict. Restore the named tool or execution environment, then rerun that check; infrastructure failures do not consume the code-repair budget.'
      : '',
    overflowed
      ? 'Verification scope capacity was exceeded. The overflow sentinel is fail-closed until successful checks cover every overflowed scope; unrelated checks cannot clear it.'
      : '',
    'A file read, directory listing, or diff cannot clear a failed test/lint/build result. Do not claim completion while any pending check remains.',
    ...focus.map(entry => repairInstruction(entry, effectiveTaskVerificationMaxFailures(state))),
    ...uncertain.map((entry) => (
      `${entry.kind}@${entry.cwd} via ${entry.commandScope || entry.tool || 'project check'} is inconclusive [${entry.code}]. Rerun a check that covers this scope after restoring the missing execution requirement; consult the structured verification details for diagnostics.`
    )),
    omitted ? `${omitted} additional scopes remain. Clearing the listed scopes will reveal the next ones.` : '',
  ].filter(Boolean).join('\n')
}

/** Replace transient host advice at a settled batch boundary. The structured
 * scope map remains authoritative even if a checkpoint lost deferred messages. */
export function reconcileRepairAdvice(messages, work) {
  if (!work) return
  const current = work.pending() ? work.repairPrompt() : ''
  let found = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== 'system' || typeof message.content !== 'string'
      || !message.content.startsWith(TASK_VERIFICATION_REPAIR_MARKER)) continue
    if (!found && current && message.content === current) found = true
    else messages.splice(index, 1)
  }
  if (current && !found) messages.push({ role: 'system', content: current })
}

export function taskVerificationRepairBlockerText(state, { locale = 'en' } = {}) {
  const pending = pendingEntries(state)
  const indeterminate = indeterminateEntries(state)
  const overflowed = verificationOverflowed(state)
  const zh = normalizeTurnLocale(locale, 'en') === 'zh'
  if (pending.length === 0 && indeterminate.length === 0 && !overflowed) return ''
  if (pending.length === 0) {
    return [
      ...indeterminate.map((entry) => (
        zh
          ? `任务验证未能得出明确结果（${entry.kind}@${entry.cwd}，检查方式：${entry.commandScope || entry.tool || '项目检查'}）[${entry.code}]。请查看结构化验证详情中的诊断信息。`
          : `Task verification could not produce a conclusive result (${entry.kind}@${entry.cwd} via ${entry.commandScope || entry.tool || 'project check'}) [${entry.code}]. See the structured verification details for diagnostics.`
      )),
      overflowed
        ? (zh
            ? '任务验证状态超过容量上限 [TASK_VERIFICATION_STATE_OVERFLOW]。'
            : 'Task verification state exceeded its bounded capacity [TASK_VERIFICATION_STATE_OVERFLOW].')
        : '',
      indeterminate.length > 0
        ? (zh
            ? `所需检查版本：${Math.max(...indeterminate.map((entry) => entry.requiredEpoch))}。`
            : `Required check epoch: ${Math.max(...indeterminate.map((entry) => entry.requiredEpoch))}.`)
        : '',
      zh
        ? '已经应用的文件修改仍予保留，但任务未标记为完成。'
        : 'The applied file changes were preserved, but the task was not marked complete.',
    ].filter(Boolean).join(' ')
  }
  const failedChecks = pending
    .map((entry) => zh
      ? `${entry.kind}@${entry.cwd}，检查方式：${entry.commandScope || entry.tool || '项目检查'}`
      : `${entry.kind}@${entry.cwd} via ${entry.commandScope || entry.tool || 'project check'}`)
    .join(', ')
  const last = [...pending].sort((left, right) => right.failures - left.failures)[0]
  const failureCount = Math.max(last.failures, Number(state.consecutiveFailures) || 0)
  if (failureCount === 0) {
    return [
      zh
        ? `最新相关修改后尚未重新运行任务验证（${failedChecks}）。`
        : `Task verification was not rerun after the latest related mutation (${failedChecks}).`,
      indeterminate.length > 0
        ? (zh
            ? '部分验证仍无明确结论。请查看结构化验证详情中的诊断信息。'
            : 'Some verification attempts remain inconclusive. See the structured verification details for diagnostics.')
        : '',
      overflowed ? (zh ? '验证状态超过容量上限。' : 'Verification state capacity was exceeded.') : '',
      zh
        ? `所需检查版本：${Math.max(...pending.map((entry) => entry.requiredEpoch))}。`
        : `Required check epoch: ${Math.max(...pending.map((entry) => entry.requiredEpoch))}.`,
      zh
        ? '已经应用的文件修改仍予保留，但任务未标记为完成。'
        : 'The applied file changes were preserved, but the task was not marked complete.',
    ].filter(Boolean).join(' ')
  }
  return [
    zh
      ? `任务验证连续失败 ${failureCount} 次后仍未通过（${failedChecks}）。`
      : `Task verification did not pass after ${failureCount} verification failures (${failedChecks}).`,
    zh
      ? `最近一次验证失败 [${last.code}] 仍未解决。请查看结构化验证详情中的诊断信息。`
      : `The latest verification failure [${last.code}] remains unresolved. See the structured verification details for diagnostics.`,
    indeterminate.length > 0
      ? (zh
          ? '部分重新检查仍无明确结论。请查看结构化验证详情中的诊断信息。'
          : 'Some reruns remain inconclusive. See the structured verification details for diagnostics.')
      : '',
    overflowed ? (zh ? '验证状态超过容量上限。' : 'Verification state capacity was exceeded.') : '',
    zh
      ? '已经应用的文件修改仍予保留，但任务未标记为完成。'
      : 'The applied file changes were preserved, but the task was not marked complete.',
  ].filter(Boolean).join(' ')
}
