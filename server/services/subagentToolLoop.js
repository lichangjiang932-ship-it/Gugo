import { projectDeliveryObservation } from './subagentDeliveryHandoff.js'
import { randomUUID } from 'node:crypto'
import { normalizeTurnLocale } from '../../shared/turnLocale.js'
import {
  callBackgroundModelWithTools,
  getModelContextWindow,
} from '../adapters/modelProxy.js'
import { createJobBudget } from '../utils/jobBudget.js'
import { validateToolCall } from '../utils/toolCallArguments.js'
import { getSideEffectExecutionLedger } from './sideEffectExecutionLedger.js'
import { buildUserModelEnv } from './modelProviderStore.js'
import {
  normalizePromptContextIds,
} from './optionalPromptContext.js'
import { createPartialResultFallback } from './partialResultFallback.js'
import { localizedTerminalModelText } from './loop/incompleteTerminalPresentation.js'
import { prepareInlineSkillsForPrompt } from './promptCompiler.js'
import { requestApproval } from './approvalGate.js'
import { createSubagentApprovalContext } from './subagentApprovalContext.js'
import {
  getSubagentExecutionPolicy,
  restoreSubagentApprovalContext,
  subagentCallApprovalContext,
  withSubagentExecutionPolicyCheckpoint,
} from './subagentExecutionPolicy.js'
import { getBuiltinSpec, getDynamicTool, getToolMetadata } from '../utils/toolSchemaCatalog.js'
import { resolveEnvLoopPolicyMode } from '../utils/endpointProfile.js'
import { SUBAGENT_DEFERRED_TOOL_NAMES, SUBAGENT_SEARCH_TOOL_SPEC } from './subagentRuntimePolicy.js'
import {
  SUBAGENT_BUDGET,
  SUBAGENT_MAX_ITERS,
  boundedTranscriptValue,
  requestTreeApproval,
} from './subagentRuntimePolicy.js'

function now() {
  return Date.now()
}

function subagentTerminalCopy(locale) {
  return normalizeTurnLocale(locale) === 'zh'
    ? {
        interruptedHeading: '探索中断',
        resultLabel: '已经查到的信息',
        clarificationPrefix: '⚠ 需要澄清',
        optionsLabel: '选项',
        reasonLabel: '原因',
        defaultBlockerKind: '未说明',
        defaultQuestion: '需要补充信息后才能继续。',
      }
    : {
        interruptedHeading: 'Exploration interrupted',
        resultLabel: 'Information found',
        clarificationPrefix: '⚠ Clarification required',
        optionsLabel: 'Options',
        reasonLabel: 'Reason',
        defaultBlockerKind: 'unspecified',
        defaultQuestion: 'More information is required before this subagent can continue.',
      }
}

/* ─── 子代理工具循环（隔离执行） ─── */

/**
 * 子代理的独立 tool call 循环。
 * 所有 tool call 结果只在子代理上下文中流转，不会污染父 session。
 *
 * @param {Object} options
 * @param {Array} options.messages - 初始消息列表
 * @param {Array} options.tools - OpenAI function-calling 工具规格
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.maxIters=SUBAGENT_MAX_ITERS]
 * @returns {Promise<Object>} 保留 completed / paused / interrupted / incomplete 等终态的 loop 结果
 */
function createSubagentToolExecutor({
  executeTool,
  authorizedToolSpecs,
  userId,
  selectedModel,
  modelProviderId,
  modelConfigRevision,
  normalizedLocale,
  skillIds,
  skillDefinitions,
  depth,
  runId,
  sessionId,
  effectiveApprovalContext,
  slotLease,
  approveTool,
  runToolLoop,
  effectiveSideEffectLedger,
}) {
  const executeLoopTool = ({
    name, args, signal, budget, toolCallId, idempotencyKey, idempotentResume,
    sideEffectRecoveryPlan, approvalContext: callApprovalContext,
  }) => {
    const approvalContext = subagentCallApprovalContext(callApprovalContext, effectiveApprovalContext, { userId })
    if (getSubagentExecutionPolicy(approvalContext, { userId })?.readOnly
        && getToolMetadata(name, { args, userId }).isReadOnly !== true) {
      return { ok: false, denied: true, policyDenied: true, executed: false,
        code: 'explicit_read_only_constraint', error: 'The parent requires read-only subagent execution.', retryable: false }
    }
    return validateToolCall({ name, args }, authorizedToolSpecs) || executeTool(name, args, {
    userId,
    modelName: selectedModel,
    modelProviderId,
    modelConfigRevision,
    locale: normalizedLocale,
    skillIds: normalizePromptContextIds(skillIds),
    skillDefinitions: prepareInlineSkillsForPrompt({ skillIds, skillDefinitions }),
    depth,
    parentRunId: runId,
    parentSessionId: sessionId,
    signal,
    budget,
    approvalContext,
    slotLease,
    approveTool,
    runToolLoop,
    sideEffectLedger: effectiveSideEffectLedger,
    toolCallId,
    idempotencyKey,
    idempotentResume,
    sideEffectRecoveryPlan,
    })
  }
  executeLoopTool.supportsIdempotentResume = (callContext) => {
    const capability = executeTool?.supportsIdempotentResume
    if (typeof capability === 'function') return capability(callContext) === true
    return capability === true
  }
  return executeLoopTool
}

function presentPausedSubagentResult(result, normalizedLocale, terminalCopy) {
  if (!result.paused || !result.clarification) return null
  const clarification = result.clarification
  const blockerKind = localizedTerminalModelText(
    normalizedLocale,
    clarification.blocker_kind,
    { strictLocale: true },
  ) || terminalCopy.defaultBlockerKind
  const question = localizedTerminalModelText(
    normalizedLocale,
    clarification.question,
    { strictLocale: true },
  ) || terminalCopy.defaultQuestion
  const options = (Array.isArray(clarification.options) ? clarification.options : [])
    .map((option) => localizedTerminalModelText(normalizedLocale, option, { strictLocale: true }))
    .filter(Boolean)
  const why = localizedTerminalModelText(
    normalizedLocale,
    clarification.why,
    { strictLocale: true },
  )
  const zh = normalizeTurnLocale(normalizedLocale) === 'zh'
  return {
    ...result,
    text: zh
      ? `${terminalCopy.clarificationPrefix}(${blockerKind}):${question}`
        + (options.length ? `\n${terminalCopy.optionsLabel}:${options.join(' / ')}` : '')
        + (why ? `\n${terminalCopy.reasonLabel}:${why}` : '')
      : `${terminalCopy.clarificationPrefix} (${blockerKind}): ${question}`
        + (options.length ? `\n${terminalCopy.optionsLabel}: ${options.join(' / ')}` : '')
        + (why ? `\n${terminalCopy.reasonLabel}: ${why}` : ''),
  }
}

async function prepareSubagentLoopPolicy({ loadCheckpoint, approvalContext, userId, tools }) {
  // Resolve host-owned checkpoint policy before any model/provider work. The
  // loop receives the same loaded snapshot, not a second mutable read.
  const loadedCheckpoint = typeof loadCheckpoint === 'function' ? await loadCheckpoint() : null
  const checkpointState = loadedCheckpoint?.state || loadedCheckpoint
  const effectiveApprovalContext = restoreSubagentApprovalContext(
    approvalContext || createSubagentApprovalContext(), checkpointState?.subagentExecutionPolicy, { userId },
  )
  const inheritedPolicy = getSubagentExecutionPolicy(effectiveApprovalContext, { userId })
  // The caller has already filtered this run's tools. Do not consult the
  // broader type catalog or let an injected loop executor widen this snapshot.
  const allowedToolSpecs = (Array.isArray(tools) ? tools : [])
    .filter((spec) => !inheritedPolicy?.readOnly
      || getToolMetadata(spec?.function?.name, { userId }).isReadOnly === true)
  // Shown up front vs. found through search_tools. The deferred ones are still
  // in the authorized snapshot below, so a mounted tool passes the very same
  // validator, approval gate and ledger as a shown one — search never widens it.
  const deferred = allowedToolSpecs.filter((spec) => SUBAGENT_DEFERRED_TOOL_NAMES.has(spec?.function?.name))
  const withSearch = deferred.length > 0
    && !allowedToolSpecs.some((spec) => spec?.function?.name === 'search_tools')
    && SUBAGENT_SEARCH_TOOL_SPEC
  const effectiveToolSpecs = [
    ...allowedToolSpecs.filter((spec) => !SUBAGENT_DEFERRED_TOOL_NAMES.has(spec?.function?.name)),
    ...(withSearch ? [SUBAGENT_SEARCH_TOOL_SPEC] : []),
  ]
  const fallbackToolSpecs = [...allowedToolSpecs, ...(withSearch ? [SUBAGENT_SEARCH_TOOL_SPEC] : [])]
  const authorizedToolSpecs = structuredClone(fallbackToolSpecs)
  return { loadedCheckpoint, effectiveApprovalContext, effectiveToolSpecs, fallbackToolSpecs, authorizedToolSpecs }
}

function createSubagentToolCompletionHandler({ fallbackToolSpecs, userId, captureDeliveryHandoff, partialResultFallback, emitTranscript }) {
  // Only canonical builtin contracts admitted in this run may contribute
  // typed evidence. A dynamic tool with the same name is never provenance.
  const canonicalDeliveryTools = new Set(fallbackToolSpecs.filter(spec => {
    const name = spec?.function?.name
    return spec === getBuiltinSpec(name) && !getDynamicTool(name, { userId })
  }).map(spec => spec.function.name))
  return (outcome) => {
    partialResultFallback.record(outcome.call, outcome.result)
    const name = outcome.call?.name
    const deliveryObservation = captureDeliveryHandoff && canonicalDeliveryTools.has(name)
      && !getDynamicTool(name, { userId }) ? projectDeliveryObservation(outcome) : null
    emitTranscript({
      type: 'tool_result',
      toolCallId: outcome.call.id,
      name: outcome.call.name,
      ok: outcome.result?.ok !== false,
      result: boundedTranscriptValue(outcome.result),
      ...(deliveryObservation ? { deliveryObservation } : {}),
    })
  }
}

export async function runSubagentToolLoop({ messages, tools, signal, maxIters = SUBAGENT_MAX_ITERS, userId = null, modelName = undefined, modelProviderId = null, modelConfigRevision = null, modelRuntimeEnv = null, skillIds = [], skillDefinitions = [], sessionId = null, runId = null, depth = 0, locale = 'zh', callModel = callBackgroundModelWithTools, executeTool = undefined, budget = null, approvalContext = null, slotLease = null, approveTool = requestApproval, runToolLoop = undefined, sideEffectLedger = null, onTranscriptEvent = null, captureDeliveryHandoff = false, loadCheckpoint = null, saveCheckpoint = null }) {
  const { loadedCheckpoint, effectiveApprovalContext, effectiveToolSpecs, fallbackToolSpecs, authorizedToolSpecs } = await prepareSubagentLoopPolicy({
    loadCheckpoint, approvalContext, userId, tools,
  })
  const effectiveBudget = budget || createJobBudget({ ...SUBAGENT_BUDGET })
  const effectiveSideEffectLedger = sideEffectLedger
    || getSideEffectExecutionLedger()
  const selectedModel = String(modelName || '').trim() || undefined
  const normalizedLocale = normalizeTurnLocale(locale)
  const terminalCopy = subagentTerminalCopy(normalizedLocale)
  const partialResultFallback = createPartialResultFallback({
    locale: normalizedLocale,
    heading: terminalCopy.interruptedHeading,
    resultLabel: terminalCopy.resultLabel,
  })
  const contextRuntimeEnv = modelRuntimeEnv || buildUserModelEnv({ userId })
  const contextWindow = getModelContextWindow({
    modelName: selectedModel,
    modelProviderId: modelRuntimeEnv ? '' : modelProviderId,
    env: contextRuntimeEnv,
  })
  const emitTranscript = (event) => {
    if (typeof onTranscriptEvent !== 'function') return
    onTranscriptEvent({ ...event, at: now() })
  }
  if (typeof runToolLoop !== 'function') {
    throw new TypeError('subagent tool loop requires an injected runToolLoop function')
  }
  const loopJob = {
    id: runId || sessionId || `subagent-${randomUUID()}`,
    userId,
    prompt: messages.findLast?.((message) => message?.role === 'user')?.content || '',
    origin: 'subagent',
    modelName: selectedModel || null,
    modelProviderId: modelProviderId || null,
    modelConfigRevision: modelConfigRevision || null,
    locale: normalizedLocale,
  }
  const loopStep = { id: runId || 'subagent-step' }
  const executeLoopTool = createSubagentToolExecutor({
    executeTool,
    authorizedToolSpecs,
    userId,
    selectedModel,
    modelProviderId,
    modelConfigRevision,
    normalizedLocale,
    skillIds,
    skillDefinitions,
    depth,
    runId,
    sessionId,
    effectiveApprovalContext,
    slotLease,
    approveTool,
    runToolLoop,
    effectiveSideEffectLedger,
  })
  const resolvedLoopPolicyMode = resolveEnvLoopPolicyMode({
    env: contextRuntimeEnv,
    modelName: selectedModel,
  })
  const result = await runToolLoop({
    ...(resolvedLoopPolicyMode ? { loopPolicyMode: resolvedLoopPolicyMode } : {}),
    job: loopJob,
    step: loopStep,
    messages,
    // Preserve registry WeakMap identities on the shown schemas; admission
    // still uses the detached private snapshot above.
    toolSpecs: effectiveToolSpecs,
    fallbackToolSpecs,
    signal,
    maxIters,
    contextWindow,
    skillId: normalizePromptContextIds(skillIds).at(0) || undefined,
    runtimeBudget: effectiveBudget,
    approvalContext: effectiveApprovalContext,
    approvalOrigin: 'subagent',
    approvalSessionId: sessionId,
    sideEffectLedger: effectiveSideEffectLedger,
    loadCheckpoint: typeof loadCheckpoint === 'function' ? () => loadedCheckpoint : null,
    saveCheckpoint: typeof saveCheckpoint === 'function' ? (checkpoint) => saveCheckpoint(
      withSubagentExecutionPolicyCheckpoint(checkpoint, effectiveApprovalContext, { userId }),
    ) : null,
    enableToolHooks: false,
    requestToolApproval: async ({ toolName, args, signal: approvalSignal }) => {
      const invalid = validateToolCall({ name: toolName, args }, authorizedToolSpecs)
      if (invalid) throw Object.assign(new Error(invalid.error), invalid)
      return requestTreeApproval({
        context: effectiveApprovalContext,
        approveTool,
        userId,
        origin: 'subagent',
        toolName,
        args,
        signal: approvalSignal,
      })
    },
    runModel: (request) => callModel({
      ...request,
      budgetScope: { userId, sessionId: sessionId || loopJob.id, modelProviderId, revision: modelConfigRevision },
      userId: modelRuntimeEnv ? null : userId,
      usageOwnerId: userId,
      modelName: selectedModel,
      modelProviderId: modelRuntimeEnv ? undefined : (modelProviderId || undefined),
      ...(modelRuntimeEnv ? { env: modelRuntimeEnv } : {}),
      skillIds: normalizePromptContextIds(skillIds),
      skillDefinitions: prepareInlineSkillsForPrompt({ skillIds, skillDefinitions }),
    }),
    executeTool: executeLoopTool,
    onModelPhase: (event) => {
      if (event.phase === 'started') {
        emitTranscript({ type: 'model_request', iteration: event.iteration, toolCount: tools?.length || 0 })
      } else if (event.phase === 'completed') {
        emitTranscript({
          type: 'model_response',
          content: boundedTranscriptValue(event.content || ''),
          toolCalls: (event.toolCalls || []).map((call) => ({
            id: call?.id || null,
            name: call?.function?.name || call?.name || null,
          })),
          usage: event.usage || null,
        })
      } else if (event.phase === 'failed') {
        emitTranscript({ type: 'model_error', error: event.error || 'model request failed' })
      }
    },
    onToolStarted: (call) => emitTranscript({
      type: 'tool_start',
      toolCallId: call.id,
      name: call.name,
      args: boundedTranscriptValue(call.args),
    }),
    onToolCompleted: createSubagentToolCompletionHandler({
      fallbackToolSpecs, userId, captureDeliveryHandoff, partialResultFallback, emitTranscript,
    }),
  })

  const paused = presentPausedSubagentResult(result, normalizedLocale, terminalCopy)
  return paused || partialResultFallback.apply(result)
}
