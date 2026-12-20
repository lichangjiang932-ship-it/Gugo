import { normalizeHostVerificationHandoff } from '../../utils/hostVerificationHandoff.js'
import { LIVE_STEERING_GUARD_MARKER } from './heuristics/directoryReview.js'
import { instructionClauses, unquotedDirectiveText } from './requestedMutationContract.js'
import { messageTextContent } from './runtimeState.js'
import { normalizeScopePath, packageScriptFamily } from './taskVerificationCheckScope.js'

// These are user intent descriptors, not shell commands to execute. The check
// still travels through existing tool selection, approval and execution.
const RUN = /\b(?:run|execute)\s+|(?:运行|执行|跑)(?:一下|一遍|一轮)?\s*/giu
const EXPLAIN = /\b(?:how\s+to|explain|instead\s+of|whether|for\s+example)\b|怎么|如何|解释|示例|例子/iu
const NEGATED = /\b(?:no|not|never|don['’]t|skip|avoid|cancel|stop)\b|不要|不用|不必|不得|不需要|不再|禁止|无需|取消|跳过|别|不\s*$/iu
const CANCEL = /(?:\b(?:skip|cancel|stop|avoid|never|do not|don['’]t|no need to|no longer|no)\s+(?:(?:run|running|execute)\s+)?(?:(?:the|any|all)\s+)?|(?:不要|不用|不必|无需|不需要|取消|跳过|停止|别|不再|不)\s*再?(?:执行|运行|跑)?(?:任何|所有)?\s*)/giu
const CANCEL_SUFFIX = /^(?:(?:不用|无需|不要|不必|别|不)再?(?:执行|运行|跑)了?|了)$/u
const PACKAGE_CHECK = /^(npm|pnpm|yarn|bun)\s+(?:run\s+)?(test|lint|typecheck|build)\b/iu
const GENERIC_CHECK = /^(?:tests?|lint|typecheck|build|checks?|commands?|测试|检查|验证|命令|构建)(?=$|\s|不用|无需|不要|不必|别|不再|了)/iu
const CHECK_ONLY_LEAD = /^(?:(?:please|just|only|now|first|then|also|next|finally|and)\b\s*|(?:请(?:你|帮我)?|帮我|麻烦你|直接|先|再|现在|只|仅)\s*)*$/iu
const JOINER = /^\s*(?:and\b|&&|以及|和|并且?|及|、)\s*(?:(?:run|execute)\s+|(?:运行|执行|跑)(?:一下|一遍|一轮)?\s*)?/iu

function readPackageCheck(text) {
  const wrap = /^[\x60"'“‘「]/u.exec(text)?.[0]
  const close = ({ '“': '”', '‘': '’', '「': '」' })[wrap] || wrap
  const rest = wrap ? text.slice(1) : text
  const match = PACKAGE_CHECK.exec(rest)
  if (!match) return null
  let after = rest.slice(match[0].length)
  if (wrap) {
    if (!after.startsWith(close)) return null
    after = after.slice(1)
  }
  const manager = match[1].toLowerCase()
  const kind = match[2].toLowerCase()
  return { manager, kind, family: packageScriptFamily(manager, kind), rest: after.trimStart() }
}

function readCheckList(text, { generic = false } = {}) {
  let tail = text.trim()
  const checks = []
  for (;;) {
    const found = readPackageCheck(tail)
    if (found) {
      const { rest, ...check } = found
      checks.push(check)
      tail = rest
    } else if (generic) {
      const match = GENERIC_CHECK.exec(tail)
      if (!match) return null
      const label = match[0].toLowerCase()
      const kind = ({ tests: 'test', 测试: 'test', 构建: 'build' })[label] ?? label
      checks.push({ kind })
      tail = tail.slice(match[0].length).trimStart()
    } else return null
    const joiner = JOINER.exec(tail)
    if (!joiner) return { checks, tail: tail.trim() }
    tail = tail.slice(joiner[0].length)
  }
}

function cancelRequestedChecks(requested, checks) {
  for (const { family, kind } of checks) {
    if (family) requested.delete(family)
    else if (/^(?:checks?|commands?|检查|验证|命令)$/u.test(kind)) requested.clear()
    else for (const [key, check] of requested) {
      if (check.kind === kind) requested.delete(key)
    }
  }
}

function applyRequestedCheckClause(requested, clause) {
  const visible = unquotedDirectiveText(clause)
  if (EXPLAIN.test(visible)) return
  // Only accept an explicit, closed list of known package checks. The
  // specification is never passed to a shell or treated as authorization.
  const acceptance = /^(?:验收(?:标准|要求|条件)?|acceptance criteria)\s*[:：]\s*(.+)$/iu.exec(clause)
  if (acceptance) {
    const checks = readCheckList(acceptance[1])
    if (checks && /^(?:(?:必须|全部|均|都)*通过|(?:must )?pass(?:es)?)?$/iu.test(checks.tail)) {
      for (const check of checks.checks) requested.set(check.family, check)
      return true
    }
  }
  for (const stop of visible.matchAll(CANCEL)) {
    const from = stop.index + stop[0].trimEnd().length
    const canceled = readCheckList(clause.slice(from), { generic: true })
    if (canceled && (!canceled.tail || CANCEL_SUFFIX.test(canceled.tail))) {
      cancelRequestedChecks(requested, canceled.checks)
      return CHECK_ONLY_LEAD.test(visible.slice(0, stop.index).trim())
    }
  }
  const postCancel = readCheckList(clause, { generic: true })
  if (postCancel && postCancel.tail && postCancel.tail !== '了' && CANCEL_SUFFIX.test(postCancel.tail)) {
    cancelRequestedChecks(requested, postCancel.checks)
    return true
  }
  let standalone = false
  for (const run of visible.matchAll(RUN)) {
    if (NEGATED.test(visible.slice(0, run.index))) continue
    // The mask may have swallowed quoted command text. Preserve only the
    // whitespace before its opener so a command quoted as an argument works.
    const from = run.index + run[0].trimEnd().length
    const action = readCheckList(clause.slice(from))
    if (!action || action.tail) continue
    for (const check of action.checks) requested.set(check.family, check)
    standalone ||= CHECK_ONLY_LEAD.test(visible.slice(0, run.index).trim())
  }
  return standalone
}

function updateRequestedChecks(requested, text) {
  let checkOnly = true
  for (const clause of instructionClauses(text).clauses) {
    if (!clause.text) continue
    const isCheckDirective = !/[?？]/u.test(clause.separator) && applyRequestedCheckClause(requested, clause.text)
    if (!isCheckDirective) checkOnly = false
  }
  return checkOnly && requested.size > 0
}

function requestedChecks(state) {
  const pinned = state.taskWork?.acceptance?.requested
  if (pinned) return pinned
  const requested = new Map()
  // Only the original, entirely recognized check directive can introduce
  // verification obligations without a requested mutation.
  const checkOnly = updateRequestedChecks(requested, String(state.executionIntentText || ''))
  const resume = state.restoredState?.pendingResumeSteering
  let remaining = state.appliedSteeringIds?.size || 0
  const updates = []
  const messages = state.convo || []
  // A pause response is a wrapped user message, separate from the counted live updates.
  let resumeText = resume?.content
  for (let i = messages.length - 1; remaining > 0 && i >= 0; i--) {
    const message = messages[i]
    if (message?.role === 'system' && messageTextContent(message.content).startsWith(LIVE_STEERING_GUARD_MARKER)) break
    if (message?.role !== 'user') continue
    const text = messageTextContent(message.content)
    if (resumeText && resume.marker && text.startsWith(resume.marker)) {
      updates.push(resumeText)
      resumeText = null
    } else {
      updates.push(text)
      remaining--
    }
  }
  if (resumeText) updateRequestedChecks(requested, resumeText)
  for (const update of updates.reverse()) updateRequestedChecks(requested, update)
  return { requested, checkOnly }
}

export function pinRequestedChecks(state, saved) {
  const initial = requestedChecks(state)
  if (Array.isArray(saved?.commands)) {
    initial.requested.clear()
    for (const label of saved.commands) {
      const check = readPackageCheck(String(label))
      if (check && !check.rest) initial.requested.set(check.family, check)
    }
    initial.checkOnly = saved.checkOnly === true
  }
  return { ...initial, steer: text => updateRequestedChecks(initial.requested, text) }
}

export function requestedCheckStatuses(state, record) {
  if (state.job?.origin !== 'chat'
    || state.approvalMode === 'plan' || state.explicitReadOnlyConstraint || state.explicitToolFree
    || normalizeHostVerificationHandoff(state.toolsConfig)) return []
  const root = state.executionScope?.projectDirectory
  if (!root) return []
  const { requested, checkOnly } = requestedChecks(state)
  // Keep post-mutation requests dormant until a real or recovered write.
  const checkOnlyTask = checkOnly && state.directExecutionRequested !== false
    && state.mutationExecutionRequested !== true
  if (!requested.size) return []
  const active = checkOnlyTask || state.mutationExecutionObserved || state.verifiedRecoveredMutationObserved === true
  record ??= state.taskWork?.verificationSnapshot?.() ?? state.taskWork?.snapshot?.()?.taskVerificationRepair
  return [...requested.values()].map(requirement => {
    const matches = entry => entry.kind === requirement.kind && entry.coverage === 'cwd'
      && entry.verifierFamily === requirement.family
      && normalizeScopePath(entry.cwd) === normalizeScopePath(root)
    const failure = record?.pending?.find(matches) || record?.indeterminate?.find(matches)
      || record?.candidates?.find(matches)
    const verified = !failure && record?.verified?.find(entry => matches(entry) && entry.verifiedEpoch === record.mutationEpoch)
    return { requirement: checkOnlyTask ? { ...requirement, checkOnly: true } : requirement, active, verified, failure }
  })
}

export function missingRequestedCheckRequirement(state) {
  return requestedCheckStatuses(state).find(check => check.active && !check.verified)?.requirement || null
}

export function missingRequestedCheck(state) {
  return missingRequestedCheckRequirement(state)?.kind || null
}

export function requestedCheckCommand(requirement) {
  return requirement.manager + ' run ' + requirement.kind
}

export function missingCheckStop(steeringLeaseId, check) {
  return {
    reason: check?.checkOnly ? 'requested_project_check_missing' : 'post_mutation_verification_missing',
    retryable: false,
    steeringLeaseId,
    missingRequirements: ['conclusive_project_verification', 'rerun_verification_scope'],
    ...(check?.checkOnly ? { taskVerification: { version: 1, checks: [{
      kind: check.kind, status: 'rerun_required', coverage: 'cwd',
      code: 'REQUESTED_PROJECT_CHECK_MISSING', commandScope: requestedCheckCommand(check),
    }] } } : {}),
  }
}
