import { PRIOR_TURN_OUTCOME_MARKER } from './controlMarkers.js'
import { shouldInheritExecutionIntent } from '../chatToolSelection.js'
import { cloneProviderReplay, geminiReplayParts } from '../../adapters/providerReplayState.js'
import { STATUS_INQUIRY_PROMPT } from '../../utils/executionIntent.js'
import { LIVE_STEERING_GUARD_MARKER } from './heuristics/directoryReview.js'
import {
  isLocalMutationCall, isMutationExecutionCall, isReadOnlyPowerShellVerificationCall,
  normalizeMutationTarget, targetsMatch,
} from './heuristics/mutationClassification.js'
import { temporaryHtmlPath, matchesCleanupHint } from './existingHtmlDelivery.js'
import { PROJECT_SCOPE_TARGET } from './heuristics/constants.js'
import { cleanupHints, extractMutationTargets, looksLikeDeletionCommand, staticDeletionTargets } from './heuristics/deletionTargets.js'
import { isSuccessfulToolResult } from './heuristics/capabilityChecks.js'

export { STATUS_INQUIRY_PROMPT }
const TERSE_COMPLETION_CLAIM = String.raw`(?:(?:yes[\s,，:：-]*)?(?:done|complete|completed|finished)|yes[\s,，:：-]+it\s+(?:is|was))`
const COMPLETION_SUBJECT = String.raw`(?:everything|it|(?:the\s+)?(?:requested\s+)?(?:task|work|changes?|deliverables?|files?))`
const COMPLETION_OBJECT = String.raw`(?:it|this|everything|(?:the\s+)?(?:requested\s+)?(?:task|work|changes?|deliverables?|files?))`
const EXPLICIT_COMPLETION_CLAIM = String.raw`(?:没有(?:任何)?(?:问题|错误|异常)|(?:已经|已|任务)(?:顺利|成功)?完成|完成了|all\s+(?:good|done|complete|completed|finished)|completed\s+successfully|it['’]s\s+(?:complete|completed|done|finished)|this\s+is\s+(?:complete|completed|done|finished)|(?:the\s+)?(?:task|work)\s+(?:complete|completed|done|finished)|${COMPLETION_SUBJECT}\s+(?:(?:is|was|are|were)\s+(?:now\s+)?(?:complete|completed|done|finished)|(?:has|have)\s+(?:finished|been\s+(?:complete|completed|done|finished)))|we(?:['’]re|\s+are)\s+(?:all\s+)?(?:complete|completed|done|finished)|(?:i|we)(?:(?:\s+have|['’]ve))?\s+(?:completed|finished)\s+${COMPLETION_OBJECT}(?:\s+successfully)?)`
const DECLARATIVE_COMPLETION_BOUNDARY = String.raw`(?=\s*(?:[.!！。](?:\s|$)|$))`
const NON_COMPLETION_CONTEXT = String.raw`(?:(?:actually|however|but)\s*[,，:]?\s*)?(?:if|unless|not\b|i\s+(?:(?:do\s+not|don['’]t)\s+think|doubt|question|(?:am|['’]m)\s+(?:not\s+)?(?:sure|certain))\b|it\s+(?:does|did)\s+not\s+(?:look|seem|appear)\b|(?:none|some)\s+of\b|not\s+all\b|only\s+(?:one|some|part\s+of)\b|(?:the\s+)?(?:logs?|report|model|assistant)\s+(?:claim(?:s|ed)?|(?:say|says|said)|report(?:s|ed)?|state(?:s|d)?)\b|according\s+to\b)`
export const FALSE_SUCCESS_STATUS = new RegExp(
  String.raw`^(?!\s*${NON_COMPLETION_CONTEXT})(?:\s*${TERSE_COMPLETION_CLAIM}${DECLARATIVE_COMPLETION_BOUNDARY}|[\s\S]*?${EXPLICIT_COMPLETION_CLAIM}${DECLARATIVE_COMPLETION_BOUNDARY})`,
  'i',
)
export const INCOMPLETE_STATUS = /(?:尚未完成|仍未完成|还没(?:有)?完成|没有完成|未完成|任务尚未|incomplete|not\s+(?:yet\s+)?complete)/i
const INTERNAL_TERMINAL_FAILURE_PATTERNS = [
  /Model call failed\s*:/i,
  /This reply could not be completed/i,
  /The requested (?:file|artifact|mutation).*?(?:was not|could not|failed)/i,
  /ARTIFACT_NOT_CREATED/i,
  /(?:tool|artifact|model)[_-](?:execution|write|call)?[_-]?failed/i,
  /(?:^|\n)\s*(?:Error|Exception|TypeError|RangeError|AbortError)\s*:/i,
  /(?:任务中断|模型预算已用尽)\s*[:：][^\n]*[A-Za-z]/,
  /任务未完全完成[^\n]*(?:保留|保存)/,
  /(?:已保留|保存当前)[^\n]*(?:残缺|文件|进展|工具结果)/,
  /(?:上面的工具结果|当前工具结果)[^\n]*(?:部分进展|已包含)/,
]

// Live user guidance is part of the current turn. Only honor the host's
// steering marker when the checkpoint records that guidance was applied.
export function currentTurnMessageStart(messages, { steeringCount = 0 } = {}) {
  if (!Array.isArray(messages)) return 0
  const steering = steeringCount > 0 ? messages.findLastIndex(message => message?.role === 'system'
    && typeof message.content === 'string' && message.content.startsWith(LIVE_STEERING_GUARD_MARKER)) : -1
  const before = steering < 0 ? messages.length : steering
  for (let index = before - 1; index >= 0; index--) {
    if (messages[index]?.role === 'user') return index + 1
  }
  return 0
}

export function latestPriorTurnOutcome(messages = []) {
  const history = Array.isArray(messages) ? messages : []
  let currentUserIndex = -1
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (history[index]?.role === 'user') {
      currentUserIndex = index
      break
    }
  }
  if (currentUserIndex < 0) return null

  let previousUserIndex = -1
  for (let index = currentUserIndex - 1; index >= 0; index -= 1) {
    if (history[index]?.role === 'user') {
      previousUserIndex = index
      break
    }
  }
  const turnStart = previousUserIndex + 1
  for (let index = currentUserIndex - 1; index >= turnStart; index -= 1) {
    const message = history[index]
    // Read authored text parts only: a typed-content array must not hide the
    // trusted prior-turn marker, and file/image metadata must not spoof it.
    const content = userMessageText(message?.content)
    if (message?.role !== 'system' || !content.startsWith(PRIOR_TURN_OUTCOME_MARKER)) continue
    const jsonLine = content.split(/\r?\n/, 3)[1]
    try {
      const parsed = JSON.parse(jsonLine || '{}')
      if (['blocked', 'failed', 'interrupted'].includes(String(parsed?.state || ''))) return parsed
    } catch { /* trusted marker with malformed legacy payload: ignore */ }
  }
  return null
}

export function restoreNamedToolSpecs(currentSpecs = [], fallbackSpecs = [], names = []) {
  const wanted = new Set(Array.from(names || [], (name) => String(name || '').trim()).filter(Boolean))
  const restored = new Map()
  for (const spec of Array.isArray(currentSpecs) ? currentSpecs : []) {
    const name = String(spec?.function?.name || '').trim()
    if (name) restored.set(name, spec)
  }
  for (const spec of Array.isArray(fallbackSpecs) ? fallbackSpecs : []) {
    const name = String(spec?.function?.name || '').trim()
    if (wanted.has(name) && !restored.has(name)) restored.set(name, spec)
  }
  return [...restored.values()]
}

export function isForcedToolChoiceCompatibilityError(error) {
  if (error?.unsafeToReplay || error?.partialModelResult || error?.name === 'AbortError'
    || error?.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN'
    || (error?.modelRequestOutcome && !['failed', 'not_sent', 'rejected'].includes(error.modelRequestOutcome))) return false
  const status = Number(error?.status ?? error?.statusCode)
  // Transport messages can quote the rejected parameter even when the
  // provider outcome is unknown. Only a definite rejection permits fallback.
  if (Number.isFinite(status)) {
    if (![400, 422].includes(status)) return false
  } else if (!['not_sent', 'rejected'].includes(error?.modelRequestOutcome)) return false

  const parameter = String(error?.param || error?.parameter || error?.error?.param || '')
  const code = String(error?.code || error?.type || error?.error?.code || error?.error?.type || '')
  const message = [
    error?.message,
    error?.reason,
    error?.responseBody,
    parameter,
    code,
  ].filter(Boolean).join(' ')
  const namesToolChoice = /tool[_ -]?choice|function[_ -]?(?:choice|call)|specific[_ -]?function/i.test(message)
    || /tool[_ -]?choice/i.test(parameter)
  const rejectsForcedChoice = /(?:not|isn't|is not)\s+supported|unsupported|invalid|unknown|unrecognized|not allowed|only\s+(?:auto|none)|must\s+be\s+(?:auto|none)|extra inputs?|不支持|无效|非法|未知|不允许|仅支持|只能/i.test(message)
  const incompatibleChoice = /tool[_ -]?choice.{0,80}cannot be used with|does not support (?:forced |named )?tool[_ -]?choice/i.test(message)
  return namesToolChoice && (rejectsForcedChoice || incompatibleChoice)
}

export function sanitizeIncompleteTerminalText(value, fallback = '') {
  const text = String(value || '').trim()
  if (!text) return fallback
  return INTERNAL_TERMINAL_FAILURE_PATTERNS.some((pattern) => pattern.test(text))
    ? fallback
    : text
}

export function sourceHandoffViolation(text) {
  const value = String(text || '').trim()
  if (!value) return null

  if (/```[^\n]*\n[\s\S]*?```/.test(value)) return 'fenced_code'
  // A quoted tag name in a structural report is not a document. Keep raw
  // markup, attributes and inline snippets subject to the handoff guard.
  const markup = value.replace(/`<(?:html|head|body|script|style)>`/giu, '')
  if (/<(?:!doctype\s+html|html\b|head\b|body\b|script\b|style\b)/i.test(markup)) return 'document_source'

  const manualHandoff = [
    /\b(?:copy|paste)\b[\s\S]{0,80}\b(?:this|the following|code|source|snippet)\b/i,
    /\b(?:save|create|rename|convert|run|execute|open|edit|modify)\b[\s\S]{0,60}\b(?:this|the following|the code|the script|the command|the file|the document|the image)\b/i,
    /(?:请|你需要|需要你|你可以|自行|手动)[\s\S]{0,60}(?:运行|执行|保存|复制|粘贴|创建|新建|打开|编辑|修改|改名|转换)/i,
    /(?:复制|粘贴)[\s\S]{0,60}(?:代码|源码|脚本)/i,
  ]
  if (manualHandoff.some((pattern) => pattern.test(value))) return 'manual_handoff'

  const sourceLikeLines = value.split(/\r?\n/).filter((line) => (
    /^\s*(?:import\s+.+|export\s+.+|(?:const|let|var)\s+[\w$]+\s*=|(?:async\s+)?function\s+\w+\s*\(|class\s+\w+|def\s+\w+\s*\(|#include\s*[<"]|public\s+static\s+|<\/?[a-z][^>]*>|[.#][\w-]+\s*\{)/i.test(line)
  )).length
  return value.length >= 600 && sourceLikeLines >= 4 ? 'source_like' : null
}

export function normalizeArtifactIdList(ids) {
  return [...new Set((Array.isArray(ids) ? ids : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean))]
}

export function sameArtifactIdList(left, right) {
  const a = normalizeArtifactIdList(left)
  const b = normalizeArtifactIdList(right)
  return a.length === b.length && a.every((id) => b.includes(id))
}

export function hasSuccessfulDeliverableSelectionCall(calls) {
  return Array.isArray(calls) && calls.some((call) => call?.name === 'set_deliverables'
    && call.checkpointStatus === 'completed' && call.checkpointResult?.ok === true)
}

export function synchronizeCheckpointToolCallMessages(messages, calls) {
  const argumentsById = new Map((Array.isArray(calls) ? calls : [])
    .map((call) => [String(call?.id || '').trim(), String(call?.argumentsText || '{}')])
    .filter(([id]) => id))
  if (argumentsById.size === 0) return messages
  return (Array.isArray(messages) ? messages : []).map((message) => {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) return message
    // A signature authenticates the provider's original message, not the
    // effective execution arguments. Keep those in the tool checkpoint/result.
    if (message.providerReplay) return message
    let changed = false
    const toolCalls = message.tool_calls.map((toolCall) => {
      const argumentsText = argumentsById.get(String(toolCall?.id || '').trim())
      if (argumentsText == null || toolCall?.function?.arguments === argumentsText) return toolCall
      changed = true
      return {
        ...toolCall,
        function: { ...toolCall.function, arguments: argumentsText },
      }
    })
    return changed ? { ...message, tool_calls: toolCalls } : message
  })
}

function parseHistoricalToolObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function normalizeRepeatedUserRequest(value) {
  return userMessageText(value).trim().replace(/\s+/g, ' ')
}

export function isExplicitLocalMutationRetryRequest(value) {
  const text = normalizeRepeatedUserRequest(value)
  if (isTaskContinuation(text)) return true
  return /^(?:(?:继续|接着)(?:$|[\s,，:：。.!！?？]|刚才|之前|上次|原来|未完成|修改|处理|修复|完成|执行|做|这个|那个|上述)|continue(?:$|\s+(?:the|that|this|previous|unfinished|same|work|task|change|edit|fix))|go\s+ahead|proceed)(?:[\s\S]{0,80})$/i.test(text)
}

// Only a continuation with no new work directive can carry a previous
// objective verbatim. New edits and cancellations have their own contracts.
export function isTaskContinuation(text) {
  return /^(?:(?:继续|接着)(?:执行|完成|处理)?(?:上次的?|之前的?|刚才的?|未完成的?)?(?:任务|工作)?(?:[，,。\s]*(?:执行)?失败(?:了)?(?:就|请)?说明原因)?|continue|resume|proceed|keep going|continue (?:the|this|previous) task)[吧啊！。.!\s]*$/iu.test(text)
}

export function isLocalMutationContinuationRequest(value, previousValue = '', { intentMode = 'auto' } = {}) {
  const text = normalizeRepeatedUserRequest(value)
  const previous = normalizeRepeatedUserRequest(previousValue)
  return isExplicitLocalMutationRetryRequest(text)
    || shouldInheritExecutionIntent(text, previous, { intentMode })
}

function pairedHistoricalToolCalls(messages) {
  const callsById = new Map()
  const resultsById = new Map()
  const duplicateCallIds = new Set()
  const duplicateResultIds = new Set()
  for (const message of messages) {
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const rawCall of message.tool_calls) {
        const id = String(rawCall?.id || '').trim()
        const name = String(rawCall?.function?.name || rawCall?.name || '').trim()
        const args = parseHistoricalToolObject(rawCall?.function?.arguments ?? rawCall?.arguments ?? rawCall?.args)
        if (!id || !name || !args) continue
        if (callsById.has(id)) duplicateCallIds.add(id)
        else callsById.set(id, { id, name, args })
      }
    } else if (message?.role === 'tool') {
      const id = String(message?.tool_call_id || '').trim()
      const result = parseHistoricalToolObject(message.content)
      if (!id || !result) continue
      if (resultsById.has(id)) duplicateResultIds.add(id)
      else resultsById.set(id, { name: String(message?.name || '').trim(), result })
    }
  }
  return [...callsById].flatMap(([id, call]) => {
    const paired = resultsById.get(id)
    return duplicateCallIds.has(id)
      || duplicateResultIds.has(id)
      || !paired
      || paired.name !== call.name
      ? []
      : [{ call, result: paired.result }]
  })
}

const LEGACY_DOTNET_FILE_READ = /\[System\.IO\.File\]::ReadAll(?:Bytes|Text|Lines)\(/i

export const MUTATION_VERIFICATION_CHECKPOINT_VERSION = 1

function completeLegacyToolHistory(history, checkpoint) {
  // A user message is not a turn boundary: live steering is also persisted as
  // role=user. Old checkpoints have no trustworthy boundary/version, so only
  // a complete, read-only history can prove that their workspace debt is false.
  if (history.find((message) => message?.role !== 'system')?.role !== 'user'
    || checkpoint.recovery
    || checkpoint.toolCalls?.length
    || history.some((message) => message?.meta?.compaction
      || message?.meta?.type === 'context_summary'
      || (message?.tool_calls != null && !Array.isArray(message.tool_calls)))) return null
  const pairs = pairedHistoricalToolCalls(history)
  const callCount = history.reduce((count, message) => (
    count + (message?.role === 'assistant' ? message.tool_calls?.length || 0 : 0)
  ), 0)
  const resultCount = history.filter((message) => message?.role === 'tool').length
  if (pairs.length !== callCount || pairs.length !== resultCount) return null
  const pairedIds = new Set(pairs.map(({ call }) => call.id))
  const progress = checkpoint.progress || {}
  if ([...(progress.observedCallIds || []), ...(progress.completedCallIds || [])]
    .some((id) => !pairedIds.has(String(id || '').trim()))
    || progress.changedFiles?.length
    || Number(progress.additions) > 0
    || Number(progress.deletions) > 0) return null
  return pairs
}

export function shouldRepairLegacyWorkspaceMutationCheckpoint(messages, checkpoint = {}, scope = {}) {
  if (Object.hasOwn(checkpoint.completionGuards || {}, 'mutationVerificationVersion')) return false
  const history = Array.isArray(messages) ? messages : []
  const pairs = completeLegacyToolHistory(history, checkpoint)
  if (!pairs) return false
  let legacyReadObserved = false
  for (const { call, result } of pairs) {
    // Failed or incomplete mutations can still have changed files. Never use
    // their result status to discard a checkpoint's outstanding verification.
    if (isMutationExecutionCall(call, result?.artifactId, scope)) return false
    const command = String(call?.args?.command || '')
    if (result?.ok === true && isSuccessfulToolResult(result)
      && LEGACY_DOTNET_FILE_READ.test(command) && isReadOnlyPowerShellVerificationCall(call)) {
      legacyReadObserved = true
    }
  }
  return legacyReadObserved
}

// A visual check can generate only disposable frames of a page that already
// existed. A paired prior read can nominate the source for fresh verification,
// never for automatic publication or as proof of a new edit.
export function trackInspectedHtmlSource(s, messages, candidates) {
  const root = s.executionScope.projectDirectory
  const frames = [...candidates].filter(target => s.isLocalHtmlTarget(target))
  const ordinaryPage = target => !temporaryHtmlPath(normalizeMutationTarget(target).split('/').at(-1))
  if (!root || !frames.length || s.requiresPersistedArtifact
    || [...s.localHtmlDeliveryTargets].some(ordinaryPage)) return
  const matchesFrame = value => frames.some(frame => targetsMatch(frame, value, s.executionScope))
  const generated = new Set()
  let source = null
  let inspected = false
  for (const { call, result } of pairedHistoricalToolCalls(messages)) {
    if (!result.ok || result.denied || result.cancelled || result.dryRun || result.executed === false
      || result.requiresUserVerification || call.id.startsWith('host_verify_')) continue
    if (call.name === 'read_file' && !generated.size) {
      const file = normalizeMutationTarget(result.absolutePath)
      if (!s.isLocalHtmlTarget(file) || !ordinaryPage(file) || !/^[a-f0-9]{64}$/u.test(result.sha256)
        || !['workspace', 'grant', 'bypass'].includes(result.scope)
        || !targetsMatch(call.args.path, file, s.executionScope)
        || !targetsMatch(file.slice(0, file.lastIndexOf('/')), root, s.executionScope)) continue
      if (source && (!targetsMatch(source.file, file, s.executionScope) || source.sha256 !== result.sha256)) return
      source = { file, sha256: result.sha256 }
    } else if (call.name === 'inspect_visual_artifact') {
      if ([...generated].some(file => targetsMatch(file, result.path, s.executionScope)
        && targetsMatch(file, call.args.path, s.executionScope))) inspected = true
    } else if (Array.isArray(call.args.expected_outputs) && Array.isArray(result.verifiedOutputs)) {
      for (const output of result.verifiedOutputs) {
        if (output?.type === 'file' && matchesFrame(output.path)
          && call.args.expected_outputs.includes(output.declaredPath)) generated.add(output.path)
      }
    }
  }
  if (!source || !inspected || s.mutationContentBinding.expectedDigest(source.file)) return
  s.localHtmlDeliveryTargets.add(source.file)
  s.localHtmlDeliveryValidationPending = true
  s.pendingMutationTargets.add(source.file)
  s.mutationContentBinding.observe([source.file], source, s.executionScope)
}

export function recoverCleanupTargets(messages, pending, scope) {
  return cleanupTargetsFromReceipts(pairedHistoricalToolCalls(messages), pending, scope)
}

export function cleanupTargetsFromReceipts(receipts, pending, scope) {
  const candidates = new Set()
  for (const { call, result } of receipts) {
    if (!isLocalMutationCall(call, scope)) continue
    const hints = cleanupHints(call, result)
    if (hints.length) {
      for (const target of pending) {
        if (hints.some(hint => matchesCleanupHint(target, hint, scope))) candidates.add(target)
      }
    }
    if (!candidates.size) continue
    // A later rewrite, including one with a partial result, supersedes cleanup.
    for (const written of extractMutationTargets(call, result)) {
      for (const candidate of candidates) {
        if (targetsMatch(candidate, written, scope)) candidates.delete(candidate)
      }
    }
  }
  return candidates
}

export function recoverPriorLocalMutationTargets(messages, currentUserMessage, {
  intentMode = 'auto', userId = null, previousUserMessage = null,
} = {}) {
  const history = Array.isArray(messages) ? messages : []
  const currentUserIndex = history.lastIndexOf(currentUserMessage)
  if (currentUserIndex <= 0) return { mutationTargets: [], deletionTargets: [] }
  let priorUserIndex = -1
  for (let index = currentUserIndex - 1; index >= 0; index -= 1) {
    if (history[index]?.role === 'user') {
      priorUserIndex = index
      break
    }
  }
  const currentRequest = normalizeRepeatedUserRequest(currentUserMessage?.content)
  const original = history.lastIndexOf(previousUserMessage, currentUserIndex - 1)
  if (original >= 0 && original < priorUserIndex && isTaskContinuation(currentRequest)) {
    const followUps = history.slice(original + 1, currentUserIndex).filter(message => message?.role === 'user')
    if (followUps.every(message => {
      const text = normalizeRepeatedUserRequest(message.content)
      return STATUS_INQUIRY_PROMPT.test(text) || isTaskContinuation(text)
    })) priorUserIndex = original
  }
  const previousRequest = normalizeRepeatedUserRequest(history[priorUserIndex]?.content)
  if (priorUserIndex < 0
    || !currentRequest
    || (currentRequest !== previousRequest
      && !isLocalMutationContinuationRequest(currentRequest, previousRequest, { intentMode }))) {
    return { mutationTargets: [], deletionTargets: [] }
  }

  const mutationTargets = new Set()
  const deletionTargets = new Set()
  const workspaceCommandRoots = new Set()
  const digests = new Map()
  for (const { call, result } of pairedHistoricalToolCalls(
    history.slice(priorUserIndex + 1, currentUserIndex),
  )) {
    if (!isMutationExecutionCall(call, null, { userId })
      || !isLocalMutationCall(call, { userId })
      || result?.ok !== true
      || !isSuccessfulToolResult(result)) continue
    const deleted = looksLikeDeletionCommand(call?.args?.command)
      ? staticDeletionTargets(call, result)
      : null
    if (deleted?.size) {
      for (const target of deleted) {
        mutationTargets.delete(target)
        digests.delete(target)
        deletionTargets.add(target)
      }
    } else {
      const targets = extractMutationTargets(call, result)
      if (targets.has(PROJECT_SCOPE_TARGET)) {
        workspaceCommandRoots.add(result.executionCwd || result.cwd || call.args?.cwd || '')
      }
      for (const target of targets) {
        deletionTargets.delete(target)
        mutationTargets.add(target)
        digests.delete(target)
        if (targets.size === 1 && /^[a-f0-9]{64}$/u.test(result.sha256 || '')) digests.set(target, result.sha256)
      }
    }
  }
  return {
    mutationTargets: [...mutationTargets], deletionTargets: [...deletionTargets],
    workspaceCommandRoots: [...workspaceCommandRoots],
    digests: Object.fromEntries(digests),
    objective: isTaskContinuation(currentRequest) ? userMessageText(history[priorUserIndex].content) : '',
  }
}

export function normalizeCompactionRecovery(value) {
  const archiveId = String(value?.archiveId || '').trim()
  if (!archiveId) return null
  const firstKeptMessageId = String(value?.firstKeptMessageId || '').trim()
  const lastCompactedMessageId = String(value?.lastCompactedMessageId || '').trim()
  const compactCheckpointSource = value?.compactCheckpointSource
  const semantic = value?.semanticSummary
  const semanticSummary = semantic && typeof semantic === 'object' ? {
    attempted: semantic.attempted === true,
    used: semantic.used === true,
    ...Object.fromEntries(['modelCalls', 'cachedCalls', 'batchCount', 'splitMessageCount', 'truncatedMessageCount', 'outputTruncatedCount']
      .map((key) => [key, Math.max(0, Math.min(1_000_000, Math.floor(Number(semantic[key]) || 0)))])),
    fallbackReason: typeof semantic.fallbackReason === 'string' ? semantic.fallbackReason.slice(0, 200) : null,
  } : null
  return {
    archiveId,
    ...(firstKeptMessageId ? { firstKeptMessageId } : {}),
    ...(lastCompactedMessageId ? { lastCompactedMessageId } : {}),
    ...(compactCheckpointSource && typeof compactCheckpointSource === 'object'
      ? { compactCheckpointSource }
      : {}),
    ...(semanticSummary ? { semanticSummary } : {}),
  }
}

export function mergeCompactionRecovery(previous, next) {
  const normalizedNext = normalizeCompactionRecovery(next)
  if (!normalizedNext) return normalizeCompactionRecovery(previous)
  return {
    ...normalizeCompactionRecovery(previous),
    ...normalizedNext,
    archiveId: normalizedNext.archiveId,
  }
}

/**
 * Read only authored text parts; never turn file/image metadata into
 * instructions. Works for both user and system-host messages, including
 * typed-content arrays restored from persistence or provider replay.
 */
export function messageTextContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => ['text', 'input_text'].includes(part?.type) && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

/** @deprecated Use {@link messageTextContent}; kept for the existing call sites. */
export const userMessageText = messageTextContent

/** Keep signed model history distinct from a host-composed/display-safe answer. */
export function modelAssistantHistoryMessage(content, response, extra = {}) {
  const providerReplay = cloneProviderReplay(response?.providerReplay)
  const reasoning = typeof response?.reasoning === 'string' ? response.reasoning : ''
  const message = {
    role: 'assistant',
    content: providerReplay ? String(response.content ?? '') : content,
    ...extra,
    ...(providerReplay ? { providerReplay } : {}),
    ...(!providerReplay && reasoning.trim() ? { reasoning_content: reasoning } : {}),
  }
  if (providerReplay) geminiReplayParts(message, providerReplay)
  return message
}
