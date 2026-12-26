import { createHash } from 'node:crypto'

import { normalizeToolResult } from './toolCallErrors.js'
import { isPlainObject, safeStringify, toolError } from './toolCallPrimitives.js'
import { createScopedFailureLedger } from './toolFailureEpisodes.js'

const NON_SUBSTANTIVE_TOOL_NAMES = new Set([
  'load_skill',
  'search_tools',
  'manage_todos', 'draft_text',
  'goal_plan_status',
  'goal_plan_propose',
  'goal_step_update',
  'goal_plan_rewrite',
  'reflect',
  'request_clarification',
  'request_directory',
  'sleep_until',
])

const OBSERVATION_TOOL_NAMES = new Set([
  'archive_list',
  'file_hash_manifest',
  'find_files',
  'find_symbol',
  'git_diff',
  'git_status',
  'grep_code',
  'image_info',
  'inspect_visual_artifact',
  'list_directory',
  'list_imports',
  'media_probe',
  'pdf_info',
  'pdf_text',
  'read_file',
  'run_project_check',
  'run_test',
])

export function isSubstantiveToolCall(call) {
  const name = String(call?.name || '').trim()
  return Boolean(name) && !NON_SUBSTANTIVE_TOOL_NAMES.has(name)
}


/** Distinct call digests kept per guard; beyond this only a count grows. */
const MAX_TRACKED_SIGNATURES = 2048

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]))
  }
  return value
}

function callSignature(call) {
  const args = call?.args ?? call?.argumentsText ?? ''
  return createHash('sha256')
    .update(`${call?.name || '<missing>'}:${safeStringify(stableValue(args))}`)
    .digest('hex')
}

const OBSERVATION_ECHO_FIELDS = new Set([
  'absolutePath', 'createdAt', 'durationMs', 'elapsedMs', 'end', 'endLine', 'filePath', 'file_path',
  'limit', 'offset', 'path', 'pattern', 'query', 'searched_path', 'start', 'startLine', 'updatedAt',
])

// Use the selectors the actual search tools execute, not display text. A
// changed result limit is not a new query; a different symbol or filter is.
function searchObservationSelectors(name, args) {
  if (name === 'find_symbol') return [args.name ?? null, args.kind ?? 'all', args.language ?? null, args.include_references === true]
  if (name === 'find_files') return [args.glob ?? null, args.file_type ?? null, args.case_sensitive === true]
  if (name === 'grep_code') {
    return [args.pattern ?? null, args.glob ?? null, args.file_type ?? null, args.case_sensitive === true, args.word === true]
  }
  return null
}

function observationScope(name, args, result) {
  const target = String(result?.absolutePath || result?.searched_path || result?.path || result?.filePath || result?.file_path
    || args.path || args.filePath || args.file_path || args.file || args.cwd || '<default>')
  const pathKey = process.platform === 'win32' ? target.replace(/\\/g, '/').toLowerCase() : target
  return JSON.stringify([name, pathKey, searchObservationSelectors(name, args)])
}

export function observationSignature(call, result) {
  const name = String(call?.name || '').trim()
  if (!OBSERVATION_TOOL_NAMES.has(name) || result?.ok !== true) return null
  const args = call?.args && typeof call.args === 'object' ? call.args : {}
  // Ignore request echoes at the root only; a path or coordinate inside an
  // entry belongs to the result and can be the new evidence the search found.
  const outcome = Object.fromEntries(Object.entries(result).filter(([key]) => !OBSERVATION_ECHO_FIELDS.has(key)))
  const serialized = safeStringify(stableValue(outcome))
  const bounded = serialized.length <= 131_072
    ? serialized
    : `${serialized.slice(0, 65_536)}:${serialized.slice(-65_536)}`
  return createHash('sha256').update(observationScope(name, args, result)).update('\0').update(bounded).digest('hex')
}

function restoredCounter(value) {
  const number = Number(value)
  return Number.isInteger(number) && number >= 0 ? number : 0
}

const MODEL_AUTHORING_ERROR_CODES = new Set([
  'tool_arguments_validation_failed',
  'invalid_tool_arguments',
  'unknown_tool',
  'tool_arguments_parse_failed',
])

function isModelAuthoringError(result) {
  return MODEL_AUTHORING_ERROR_CODES.has(String(result?.code || ''))
}

function sameToolFailureAdvisory({ tool, count, level }) {
  const guidance = [
    'Analyze the concrete errors before another attempt. Do not keep guessing arguments; choose a materially different strategy.',
    'Stop varying the same approach. Change executor or workflow, verify a new hypothesis, or identify one specific missing prerequisite.',
    'You are approaching the hard no-progress limit. Use a fundamentally different path, request one concrete missing input, or finish with the verified partial result.',
  ][Math.min(Math.max(level, 1), 3) - 1]
  return {
    code: 'tool_failure_strategy_required',
    tool,
    count,
    level,
    content: `Tool ${tool} has failed ${count} times without recovering. ${guidance}`,
  }
}

function restoreAdvisoryThresholds(value, hardLimit) {
  return new Map(
    Object.entries(value && typeof value === 'object' ? value : {})
      .map(([name, threshold]) => [String(name || '').trim(), restoredCounter(threshold)])
      .filter(([name, threshold]) => name && threshold > 0 && threshold < hardLimit),
  )
}

function observationTargetKey(call, result) {
  const name = String(call?.name || '').trim()
  if (!OBSERVATION_TOOL_NAMES.has(name) || result?.ok !== true) return null
  const args = call?.args && typeof call.args === 'object' ? call.args : {}
  // Sequential pagination across genuinely truncated chunks of a large file is
  // forward progress, not thrashing (duplicate chunks are still caught by
  // observationSignature and repeated_tool_call).
  if (name === 'read_file'
    && (result?.truncated === true || result?.hasMore === true)
    && Number(args.offset) > 0) {
    return null
  }
  return createHash('sha256').update('target\0').update(observationScope(name, args, result)).digest('hex')
}

function resetToolLoopRepetition(state) {
  state.lastSignature = null
  state.repeatedCallStreak = 0
  state.recentSignatures.length = 0
  state.recentObservationSignatures.length = 0
  state.recentObservationTargets.length = 0
}

function beforeToolCall(state, call) {
  const signature = callSignature(call)
  // Only the count of distinct calls is reported; a long turn must not keep a
  // digest of every call it ever made, so the set is capped and the overflow counted.
  if (!state.seenSignatures.has(signature)) {
    if (state.seenSignatures.size < MAX_TRACKED_SIGNATURES) state.seenSignatures.add(signature)
    else state.untrackedUniqueCalls += 1
  }
  state.recentSignatures.push(signature)
  if (state.recentSignatures.length > state.safeWindowSize) state.recentSignatures.shift()
  const windowOccurrences = state.recentSignatures.reduce(
    (count, candidate) => count + (candidate === signature ? 1 : 0),
    0,
  )
  if (signature === state.lastSignature) state.repeatedCallStreak += 1
  else {
    state.lastSignature = signature
    state.repeatedCallStreak = 1
  }
  if (state.repeatedCallStreak > state.maxRepeatedCalls) {
    const reason = `同一工具调用已连续重复 ${state.repeatedCallStreak} 次，未取得新进展`
    return {
      ok: false,
      reason,
      result: toolError('repeated_tool_call', reason, {
        retryable: false,
        hint: '请停止重复调用，改用已有结果收尾或换一种方法。',
      }),
    }
  }
  if (windowOccurrences > state.safeWindowRepeatLimit) {
    const reason = `同一工具调用在最近 ${state.recentSignatures.length} 次调用中已重复 ${windowOccurrences} 次，未取得实质进展`
    return {
      ok: false,
      reason,
      result: toolError('repeated_tool_call_window', reason, {
        retryable: false,
        hint: '请停止交替重复读取或搜索，改用已有结果执行修改、完成验证或明确报告一个具体阻塞。',
      }),
    }
  }
  if (state.consecutiveErrors >= state.maxConsecutiveErrors) {
    const reason = `工具已连续失败 ${state.consecutiveErrors} 次`
    return { ok: false, reason, result: toolError('tool_error_streak', reason, { retryable: false }) }
  }
  if (state.consecutiveAuthoringErrors >= state.maxAuthoringErrors) {
    const reason = `模型已连续 ${state.consecutiveAuthoringErrors} 次写出不合法的工具参数`
    return {
      ok: false,
      reason,
      result: toolError('tool_error_streak', reason, {
        retryable: false,
        hint: '当前模型可能不擅长 function calling，可在 provider 设置里关闭该模型的工具支持，或换一个更大的模型。',
      }),
    }
  }
  return { ok: true }
}

function afterToolResult(state, result, call = null) {
  const normalized = normalizeToolResult(result)
  if (normalized.ok !== false) {
    if (!call || isSubstantiveToolCall(call)) {
      state.consecutiveErrors = 0
      state.consecutiveAuthoringErrors = 0
    }
    return { ok: true }
  }
  if (isModelAuthoringError(normalized)) {
    state.consecutiveAuthoringErrors += 1
    if (state.consecutiveAuthoringErrors >= state.maxAuthoringErrors) {
      const reason = `模型已连续 ${state.consecutiveAuthoringErrors} 次写出不合法的工具参数`
      return { ok: false, reason, result: toolError('tool_error_streak', reason, { retryable: false }) }
    }
    return { ok: true }
  }
  state.consecutiveErrors += 1
  if (state.consecutiveErrors >= state.maxConsecutiveErrors) {
    const reason = `工具已连续失败 ${state.consecutiveErrors} 次`
    return { ok: false, reason, result: toolError('tool_error_streak', reason, { retryable: false }) }
  }
  return { ok: true }
}

function recordToolObservation(state, call, normalized) {
  const name = String(call?.name || '').trim()
  const observation = observationSignature(call, normalized)
  if (!observation) return null
  state.recentObservationSignatures.push(observation)
  if (state.recentObservationSignatures.length > state.safeObservationWindowSize) {
    state.recentObservationSignatures.shift()
  }
  const occurrences = state.recentObservationSignatures.reduce(
    (count, candidate) => count + (candidate === observation ? 1 : 0),
    0,
  )
  if (occurrences > state.safeObservationRepeatLimit) {
    const reason = `工具 ${name} 在最近 ${state.recentObservationSignatures.length} 次观察中重复返回相同状态 ${occurrences} 次，未取得新进展`
    return {
      ok: false,
      reason,
      result: toolError('repeated_tool_observation', reason, {
        retryable: false,
        hint: '停止继续改变无关参数；请使用已有观察结果执行下一步、验证交付，或报告一个具体阻塞。',
      }),
    }
  }
  const targetKey = observationTargetKey(call, normalized)
  if (!targetKey) return null
  state.recentObservationTargets.push(targetKey)
  if (state.recentObservationTargets.length > state.safeObservationWindowSize) {
    state.recentObservationTargets.shift()
  }
  const targetOccurrences = state.recentObservationTargets.reduce(
    (count, candidate) => count + (candidate === targetKey ? 1 : 0),
    0,
  )
  if (targetOccurrences <= state.safeTargetObservationLimit) return null
  const reason = `工具 ${name} 在最近 ${state.recentObservationTargets.length} 次观察中对同一目标反复探测 ${targetOccurrences} 次，仍未推进到修改或验证`
  return {
    ok: false,
    reason,
    result: toolError('repeated_target_observation_thrash', reason, {
      retryable: false,
      hint: '停止在同一文件或目录上不断微调 offset/glob/query 重复探测；请直接基于已有上下文执行修改、运行检查或明确说明阻塞原因。',
    }),
  }
}

function afterToolCall(state, call, result, { executed = true } = {}) {
  const name = String(call?.name || '').trim()
  if (!name) return { ok: true }
  const normalized = normalizeToolResult(result)
  const scoped = executed && isSubstantiveToolCall(call) && !isModelAuthoringError(normalized)
    ? state.scopedFailures.observe(call, normalized, callSignature(call)) : null
  if (normalized.ok !== false) {
    const observationFailure = recordToolObservation(state, call, normalized)
    if (observationFailure) return observationFailure
    if (isSubstantiveToolCall(call)) {
      state.failedToolCounts.delete(name)
      state.firedToolAdvisoryThresholds.delete(name)
      state.pendingToolAdvisoryThresholds.delete(name)
    }
    return { ok: true }
  }
  if (isModelAuthoringError(normalized)) return { ok: true }
  const count = (state.failedToolCounts.get(name) || 0) + 1
  state.failedToolCounts.set(name, count)
  if (count >= state.sameToolFailureHardLimit) {
    const reason = `工具 ${name} 已连续失败 ${count} 次，达到无进展硬上限`
    return {
      ok: false,
      reason,
      result: toolError('tool_no_progress_hard_limit', reason, {
        retryable: false,
        hint: '停止继续猜测参数；请基于已有结果简短收尾，或明确说明唯一缺失条件。',
      }),
    }
  }
  if (scoped?.hard) {
    const reason = `Tool ${name} encountered the same failure in one exact operation ${scoped.operationCount} times despite other successful operations.`
    return { ok: false, reason, result: toolError('tool_scoped_no_progress_hard_limit', reason, {
      retryable: false,
      hint: 'Stop repeating variants of this failed operation. Change the concrete hypothesis or report the unresolved prerequisite with verified partial results.',
    }) }
  }
  let threshold = 0
  let level = 0
  for (let index = 0; index < state.advisoryThresholds.length; index += 1) {
    if (count < state.advisoryThresholds[index]) break
    threshold = state.advisoryThresholds[index]
    level = index + 1
  }
  const knownThreshold = Math.max(
    state.firedToolAdvisoryThresholds.get(name) || 0,
    state.pendingToolAdvisoryThresholds.get(name) || 0,
  )
  if (threshold <= knownThreshold) return { ok: true }
  state.pendingToolAdvisoryThresholds.set(name, threshold)
  return { ok: true, advisory: sameToolFailureAdvisory({ tool: name, count, level }) }
}

function pendingToolAdvisories(state) {
  const existing = [...state.pendingToolAdvisoryThresholds.entries()].map(([tool, threshold]) => {
    const configuredIndex = state.advisoryThresholds.indexOf(threshold)
    const level = configuredIndex >= 0
      ? configuredIndex + 1
      : Math.max(1, state.advisoryThresholds.filter((value) => value <= threshold).length)
    return sameToolFailureAdvisory({
      tool,
      level,
      count: state.failedToolCounts.get(tool) || threshold,
    })
  })
  const strongest = new Map(existing.map(item => [item.tool, item]))
  for (const advisory of state.scopedFailures.pending()) {
    const previous = strongest.get(advisory.tool)
    if (previous && (previous.level > advisory.level
      || (previous.level === advisory.level && previous.count >= advisory.count))) continue
    strongest.set(advisory.tool, {
      ...sameToolFailureAdvisory(advisory),
      content: `Tool ${advisory.tool} hit the same scoped failure ${advisory.count} times. Unrelated successful operations have not resolved it. Verify a materially different hypothesis or retry the actual failed operation only after a relevant correction.`,
    })
  }
  return [...strongest.values()]
}

function commitPendingToolAdvisories(state) {
  for (const [tool, threshold] of state.pendingToolAdvisoryThresholds) {
    state.firedToolAdvisoryThresholds.set(
      tool,
      Math.max(state.firedToolAdvisoryThresholds.get(tool) || 0, threshold),
    )
  }
  state.pendingToolAdvisoryThresholds.clear()
  state.scopedFailures.commitPending()
}

function markToolLoopProgress(state, call = null) {
  if (!call) {
    resetToolLoopRepetition(state)
    return
  }
  const signature = callSignature(call)
  const currentStreak = signature === state.lastSignature
    ? Math.max(1, state.repeatedCallStreak)
    : 1
  state.lastSignature = signature
  state.repeatedCallStreak = currentStreak
  state.recentSignatures.splice(
    0,
    state.recentSignatures.length,
    ...Array(currentStreak).fill(signature).slice(-state.safeWindowSize),
  )
  state.recentObservationSignatures.length = 0
  state.recentObservationTargets.length = 0
}

function snapshotToolLoopGuard(state) {
  return {
    consecutiveErrors: state.consecutiveErrors,
    consecutiveAuthoringErrors: state.consecutiveAuthoringErrors,
    uniqueCalls: state.seenSignatures.size + state.untrackedUniqueCalls,
    repeatedCallStreak: state.repeatedCallStreak,
    lastSignature: state.lastSignature,
    recentSignatures: [...state.recentSignatures],
    recentObservationSignatures: [...state.recentObservationSignatures],
    recentObservationTargets: [...state.recentObservationTargets],
    failedTools: Object.fromEntries(state.failedToolCounts),
    firedToolAdvisoryThresholds: Object.fromEntries(state.firedToolAdvisoryThresholds),
    pendingToolAdvisoryThresholds: Object.fromEntries(state.pendingToolAdvisoryThresholds),
    scopedFailureEpisodes: state.scopedFailures.snapshot(),
  }
}

/** No-progress circuit breaker for repeated calls and consecutive failures. */
export function createToolLoopGuard({
  maxRepeatedCalls = 3,
  maxWindowRepeatedCalls = 6,
  repeatWindowSize = 24,
  maxRepeatedObservations = 6,
  maxSameTargetObservations = 12,
  observationWindowSize = 24,
  maxConsecutiveErrors = 6,
  maxAuthoringErrors = 20,
  maxSameToolFailures = 20,
  sameToolFailureAdvisoryThresholds = [4, 8, 12],
  initialState = null,
} = {}) {
  const restored = initialState && typeof initialState === 'object' ? initialState : {}
  const sameToolFailureHardLimit = Number.isFinite(Number(maxSameToolFailures))
    ? Math.max(1, Math.floor(Number(maxSameToolFailures)))
    : 20
  const advisoryThresholds = [...new Set(
    Array.isArray(sameToolFailureAdvisoryThresholds) ? sameToolFailureAdvisoryThresholds : [],
  )]
    .filter((value) => Number.isInteger(value) && value >= 1 && value < sameToolFailureHardLimit)
    .sort((left, right) => left - right)
  const firedToolAdvisoryThresholds = restoreAdvisoryThresholds(
    restored.firedToolAdvisoryThresholds,
    sameToolFailureHardLimit,
  )
  const pendingToolAdvisoryThresholds = restoreAdvisoryThresholds(
    restored.pendingToolAdvisoryThresholds,
    sameToolFailureHardLimit,
  )
  for (const [name, threshold] of pendingToolAdvisoryThresholds) {
    if (threshold <= (firedToolAdvisoryThresholds.get(name) || 0)) {
      pendingToolAdvisoryThresholds.delete(name)
    }
  }
  const lastSignature = /^[a-f0-9]{64}$/u.test(String(restored.lastSignature || ''))
    ? String(restored.lastSignature)
    : null
  const safeWindowSize = Math.max(2, Math.floor(Number(repeatWindowSize) || 24))
  const state = {
    maxRepeatedCalls,
    maxConsecutiveErrors,
    maxAuthoringErrors,
    sameToolFailureHardLimit,
    advisoryThresholds,
    scopedFailures: createScopedFailureLedger({ initial: restored.scopedFailureEpisodes,
      hardLimit: sameToolFailureHardLimit, thresholds: advisoryThresholds }),
    safeWindowSize,
    safeWindowRepeatLimit: Math.max(
      Math.floor(Number(maxRepeatedCalls) || 3) + 1,
      Math.floor(Number(maxWindowRepeatedCalls) || 6),
    ),
    safeObservationWindowSize: Math.max(2, Math.floor(Number(observationWindowSize) || 24)),
    safeObservationRepeatLimit: Math.max(2, Math.floor(Number(maxRepeatedObservations) || 6)),
    safeTargetObservationLimit: Math.max(3, Math.floor(Number(maxSameTargetObservations) || 12)),
    seenSignatures: new Set(),
    untrackedUniqueCalls: 0,
    failedToolCounts: new Map(
      Object.entries(restored.failedTools && typeof restored.failedTools === 'object'
        ? restored.failedTools
        : {})
        .map(([name, count]) => [String(name || '').trim(), restoredCounter(count)])
        .filter(([name, count]) => name && count > 0),
    ),
    firedToolAdvisoryThresholds,
    pendingToolAdvisoryThresholds,
    consecutiveErrors: restoredCounter(restored.consecutiveErrors),
    consecutiveAuthoringErrors: restoredCounter(restored.consecutiveAuthoringErrors),
    lastSignature,
    repeatedCallStreak: lastSignature ? restoredCounter(restored.repeatedCallStreak) : 0,
    recentSignatures: Array.isArray(restored.recentSignatures)
      ? restored.recentSignatures.map(String).filter((value) => /^[a-f0-9]{64}$/u.test(value)).slice(-safeWindowSize)
      : [],
    recentObservationSignatures: Array.isArray(restored.recentObservationSignatures)
      ? restored.recentObservationSignatures.map(String)
          .filter((value) => /^[a-f0-9]{64}$/u.test(value))
          .slice(-Math.max(2, Math.floor(Number(observationWindowSize) || 24)))
      : [],
    recentObservationTargets: Array.isArray(restored.recentObservationTargets)
      ? restored.recentObservationTargets.map(String)
          .filter((value) => /^[a-f0-9]{64}$/u.test(value))
          .slice(-Math.max(2, Math.floor(Number(observationWindowSize) || 24)))
      : [],
  }
  return {
    before: (call) => beforeToolCall(state, call),
    after: (result, call = null) => afterToolResult(state, result, call),
    afterCall: (call, result, observation) => afterToolCall(state, call, result, observation),
    hasScopedFailure: call => state.scopedFailures.hasOperation(callSignature(call)),
    pendingAdvisories: () => pendingToolAdvisories(state),
    commitPendingAdvisories: () => commitPendingToolAdvisories(state),
    markProgress: (call = null) => markToolLoopProgress(state, call),
    resetRepetition: () => resetToolLoopRepetition(state),
    snapshot: () => snapshotToolLoopGuard(state),
  }
}
