import { normalizeModelPhaseProgress } from '../../shared/modelPhaseProgress.js'
import { prepareToolLoopVision } from './modelToolLoopVision.js'
import { logger, logWarn } from '../utils/logger.js'
import { withRetry } from '../utils/modelRetry.js'
import { buildUserModelEnv } from '../services/modelProviderStore.js'
import { getRuntimeEnv } from '../utils/runtimeEnv.js'
import { fetchWithEnvProxy } from './proxyFetch.js'
import { getEffectiveModelProviderProvenance, isNativeProviderKind } from './nativeModelProviders.js'
import {
  parseModelProviderResponse,
  modelHttpResponseError,
  stripEmbeddedReasoning,
} from './modelProviderResponse.js'
import { isContextOverflowWithoutGeneration, isParsedContextOverflow } from './modelContextOverflow.js'
import { createEmptyModelResponseError } from './sseLifecycle.js'
import { createTextToolCallDeltaFilter, extractTextToolCalls } from '../utils/textToolCalls.js'
import { calculateModelCostUsd, recordUsage } from './modelUsage.js'
import {
  assertModelConfigured,
  withRedactedModelErrors,
} from './modelProxyErrors.js'
import {
  modelRequestOutcomeUnknown,
  throwIfModelRequestAbortedBeforeSend,
} from './modelRequestOutcome.js'
import {
  profileForConfig,
} from './modelEndpoint.js'
import { createModelProviderAttempt } from './modelRequestAttempt.js'
import {
  buildModelProviderRequest,
} from './modelRequestBuilder.js'
import { fetchWithTimeout } from './modelRequestTransport.js'
import { createReportedModelTracker } from '../../shared/reportedModel.js'
import { streamOpenAICompatible } from './modelProxyResponseCoordinator.js'
import {
  loadModelConfig,
  resolveModelFailoverConfigs,
} from './modelProviderConfig.js'
import { runWithProviderFailover, streamWithProviderFailover } from './modelFailover.js'
import {
  hasVisionContent,
  pickAllowedModel,
} from './modelRuntimeCatalog.js'
import { canonicalStreamToolCalls } from './modelStreamToolCalls.js'
import { getModelWireDiagnostics } from './modelWireDiagnostics.js'
import { requestBudgetContext } from './agentBudgetRuntime.js'
import { classifyResponse, draftReasoningWindow, recoveryReasoningWindow } from './modelBudget.js'
import { withOutputTokenLimit, streamingTimingMetrics, streamContent } from './modelInvocationSupport.js'

function parseInvocationResponse(data, profile, { providerRequest, modelRequestId, signal, requestHops }) {
  try { return parseModelProviderResponse(data, profile, { providerRequest }) }
  catch (error) {
    if (!isParsedContextOverflow(error)) throw error
    const followedSubmission = requestHops > 1 && String(providerRequest.init?.method || '').toUpperCase() === 'POST'
    // A confirmed overflow at a follow-up endpoint is not a rejection of the
    // original model submission. Keep usage without making replay eligible.
    const evidence = followedSubmission && isContextOverflowWithoutGeneration(error)
      ? Object.assign(new Error('Model redirect follow-up did not establish the initial request outcome.', { cause: error }), {
          code: 'MODEL_REDIRECT_CONTEXT_OUTCOME_UNPROVEN', retryable: false, ...(error.usage ? { usage: error.usage } : {}),
        })
      : error
    throw modelRequestOutcomeUnknown(evidence, { modelRequestId, phase: 'response', responseReceived: true,
      externalAborted: signal?.aborted === true })
  }
}

function providerAttemptNotSent(error) {
  try { error.unsafeToReplay = true; error.retryable = false; error.modelRequestOutcome = 'not_sent' } catch { /* immutable error */ }
  if (error?.name === 'AbortError' || (error?.unsafeToReplay === true && error?.retryable === false
    && error?.modelRequestOutcome === 'not_sent')) return error
  // A frozen persistence error must not regain retryability merely because
  // host observers cannot annotate it. Preserve cancellation identity above.
  const failure = new Error('Provider attempt observation could not be persisted before send.', { cause: error })
  failure.code = /^[A-Z0-9_]{1,96}$/u.test(String(error?.code || '')) ? error.code : 'MODEL_PROVIDER_ATTEMPT_OBSERVER_FAILED'
  return Object.assign(failure, { unsafeToReplay: true, retryable: false, modelRequestOutcome: 'not_sent' })
}

function createProviderAttemptTracker(candidates, onProviderAttempt) {
  if (typeof onProviderAttempt !== 'function') return null
  const providerAttempts = new Map()
  let physicalAttempt = 0
  return async ({ config, profile, requestUrl, wireDiagnostics }) => {
    physicalAttempt += 1
    const providerAttempt = (providerAttempts.get(config) || 0) + 1
    providerAttempts.set(config, providerAttempt)
    const failoverIndex = Math.max(0, candidates.indexOf(config))
    const attempt = createModelProviderAttempt({
      config,
      profile,
      requestUrl,
      providerCapability: getEffectiveModelProviderProvenance(profile?.kind),
      physicalAttempt,
      providerAttempt,
      failoverIndex,
    })
    try {
      await onProviderAttempt(wireDiagnostics ? { ...attempt, wireDiagnostics } : attempt)
    } catch (error) {
      // The host checkpoint is the write-ahead record for this network side
      // effect. If it cannot be persisted, no retry/failover may bypass it.
      throw providerAttemptNotSent(error)
    }
  }
}

export async function callBackgroundModel({
  messages,
  maxTokens,
  modelName,
  modelProviderId = '',
  userId,
  usageOwnerId = userId,
  env = getRuntimeEnv(),
  fetchImpl = fetchWithEnvProxy,
  signal,
  modelRequestId,
  onProviderAttempt,
} = {}) {
  const runtimeEnv = buildUserModelEnv({ userId, env })
  const config = assertModelConfigured(loadModelConfig(runtimeEnv))
  const selectedModel = pickAllowedModel({
    requestedModel: modelName,
    requestedProviderId: modelProviderId,
    config,
    env: runtimeEnv,
  })
  const candidates = resolveModelFailoverConfigs({
    modelName: selectedModel,
    providerId: modelProviderId,
    env: runtimeEnv,
  }).map((candidate) => withOutputTokenLimit(candidate, maxTokens))
  const trackProviderAttempt = createProviderAttemptTracker(candidates, onProviderAttempt)
  return runWithProviderFailover(candidates, async (candidate) => {
    const profile = profileForConfig(candidate, runtimeEnv)
    const providerRequest = buildModelProviderRequest({
      config: candidate,
      messages,
      stream: false,
      env: runtimeEnv,
      profile,
      modelRequestId,
      cacheOwnerId: usageOwnerId,
    })
    const { url, init } = providerRequest
    return withRetry(() => withRedactedModelErrors(candidate, async () => {
      throwIfModelRequestAbortedBeforeSend(signal)
      await trackProviderAttempt?.({ config: candidate, profile, requestUrl: url, wireDiagnostics: getModelWireDiagnostics(providerRequest) })
      throwIfModelRequestAbortedBeforeSend(signal)
      // ★ 原来这里完全没有超时 —— 一个挂死的本地端点会让 job 永远卡在
      // running,不发事件、不发通知,只能重启进程。
      let response
      let text
      let requestHops = 0
      let responseReceived = false
      try {
        ({ response, consumed: text } = await fetchWithTimeout(fetchImpl, url, init, {
          timeoutMs: profile.timeouts.backgroundMs,
          externalSignal: signal,
          phase: 'background',
          config: candidate,
          onRequestStart: () => {
            throwIfModelRequestAbortedBeforeSend(signal)
            requestHops += 1
          },
          onResponse: () => { responseReceived = true },
          consumeResponse: (received) => received.text(),
        }))
      } catch (error) {
        throw modelRequestOutcomeUnknown(error, {
          modelRequestId,
          phase: responseReceived ? 'response' : 'request',
          responseReceived,
          externalAborted: signal?.aborted === true,
          requestStarted: requestHops > 0,
        })
      }
      let data
      try {
        data = text ? JSON.parse(text) : null
      } catch {
        data = { raw: text }
      }
      if (!response.ok) {
        const error = modelHttpResponseError(data, response)
        throw modelRequestOutcomeUnknown(error, {
          modelRequestId,
          phase: 'response',
          responseReceived: true,
          externalAborted: signal?.aborted === true,
        })
      }
      const parsed = parseInvocationResponse(data, profile, { providerRequest, modelRequestId, signal, requestHops })
      recordUsage(candidate.modelName, parsed.usage, { ownerId: usageOwnerId })
      if (!parsed.content) throw createEmptyModelResponseError(parsed.finishReason)
      return parsed.content
    }), {
      signal,
      onRetry: ({ attempt, delayMs, error }) => {
        logWarn('model.retry', error, { attempt, delayMs, model: candidate.modelName, provider: candidate.providerId })
      },
    })
  }, { signal })
}

/**
 * Bind follow-up background work to the exact Provider + model that produced
 * the parent result. The environment snapshot is intentionally kept in memory
 * only; callers must never persist or serialize it because it may contain
 * credentials.
 */
export function createBoundBackgroundModelCaller({
  callModel = callBackgroundModel,
  env,
  modelName,
  providerId,
  usageOwnerId = null,
} = {}) {
  const runtimeEnv = env && typeof env === 'object' ? { ...env } : {}
  const selectedModel = String(modelName || '').trim()
  const selectedProvider = String(providerId || '').trim()
  if (!selectedModel || !selectedProvider) {
    throw new TypeError('a resolved modelName and providerId are required')
  }
  return ({ messages, signal } = {}) => callModel({
    messages,
    signal,
    userId: null,
    usageOwnerId,
    env: runtimeEnv,
    modelName: selectedModel,
    modelProviderId: selectedProvider,
  })
}

/**
 * 与 callBackgroundModel 同一条路径,但额外支持 tools 字段 + 返回 tool_calls。
 * jobRuntime 的 server-side tools loop 用这个入口。
 *
 * @returns {Promise<{content:string, toolCalls:Array}>}
 */
export async function callBackgroundModelWithTools({
  budgetScope,
  budgetRetry,
  messages,
  maxTokens,
  tools,
  toolChoice,
  modelName,
  modelProviderId = '',
  userId,
  usageOwnerId = userId,
  env = getRuntimeEnv(),
  fetchImpl = fetchWithEnvProxy,
  signal,
  modelRequestId,
  onProviderAttempt,
} = {}) {
  const runtimeEnv = buildUserModelEnv({ userId, env })
  const config = assertModelConfigured(loadModelConfig(runtimeEnv))
  const selectedModel = pickAllowedModel({
    requestedModel: modelName,
    requestedProviderId: modelProviderId,
    config,
    env: runtimeEnv,
  })
  const candidates = resolveModelFailoverConfigs({
    modelName: selectedModel,
    providerId: modelProviderId,
    env: runtimeEnv,
  }).map((candidate) => withOutputTokenLimit(candidate, maxTokens))
  const trackProviderAttempt = createProviderAttemptTracker(candidates, onProviderAttempt)
  return runWithProviderFailover(candidates, async (candidate) => {
    const profile = profileForConfig(candidate, runtimeEnv)
    let budgetReceipt
    const budgetContext = budgetScope ? await requestBudgetContext({
      config: candidate, env: runtimeEnv, scope: budgetScope, retry: budgetRetry, signal,
      fetchImpl: fetchImpl === fetchWithEnvProxy ? globalThis.fetch : fetchImpl,
      onReceipt: receipt => { budgetReceipt = receipt },
    }) : null
    const providerRequest = buildModelProviderRequest({
      config: candidate,
      messages,
      stream: false,
      tools,
      toolChoice,
      budgetContext,
      env: runtimeEnv,
      profile,
      modelRequestId,
      cacheOwnerId: usageOwnerId,
    })
    const { url, init } = providerRequest
    return withRetry(() => withRedactedModelErrors(candidate, async () => {
      throwIfModelRequestAbortedBeforeSend(signal)
      await trackProviderAttempt?.({ config: candidate, profile, requestUrl: url, wireDiagnostics: getModelWireDiagnostics(providerRequest) })
      throwIfModelRequestAbortedBeforeSend(signal)
      let response
      let text
      let requestHops = 0
      let responseReceived = false
      try {
        ({ response, consumed: text } = await fetchWithTimeout(fetchImpl, url, init, {
          timeoutMs: profile.timeouts.backgroundMs,
          externalSignal: signal,
          phase: 'background',
          config: candidate,
          onRequestStart: () => {
            throwIfModelRequestAbortedBeforeSend(signal)
            requestHops += 1
          },
          onResponse: () => { responseReceived = true },
          consumeResponse: (received) => received.text(),
        }))
      } catch (error) {
        throw modelRequestOutcomeUnknown(error, {
          modelRequestId,
          phase: responseReceived ? 'response' : 'request',
          responseReceived,
          externalAborted: signal?.aborted === true,
          requestStarted: requestHops > 0,
        })
      }
      let data
      try {
        data = text ? JSON.parse(text) : null
      } catch {
        data = { raw: text }
      }
      if (!response.ok) {
        const error = modelHttpResponseError(data, response)
        throw modelRequestOutcomeUnknown(error, {
          modelRequestId,
          phase: 'response',
          responseReceived: true,
          externalAborted: signal?.aborted === true,
        })
      }
      const parsed = parseInvocationResponse(data, profile, { providerRequest, modelRequestId, signal, requestHops })
      const compatibilityCall = parsed.nativeContent || parsed.toolCalls?.length ? null : extractTextToolCalls(parsed.content)
      const usage = parsed.usage
      const costUsd = calculateModelCostUsd({
        providerId: candidate.providerId,
        modelName: candidate.modelName,
        endpointProfile: profile,
        usage,
        env: runtimeEnv,
      })
      recordUsage(candidate.modelName, usage, { ownerId: usageOwnerId })
      return {
        ...budgetFailureFields(budgetReceipt, parsed),
        content: compatibilityCall?.detected ? compatibilityCall.content : parsed.content,
        toolCalls: compatibilityCall?.toolCalls?.length ? compatibilityCall.toolCalls : parsed.toolCalls,
        usage,
        finishReason: parsed.finishReason,
        ...(parsed.providerReplay ? { providerReplay: parsed.providerReplay } : {}),
        ...(parsed.nativeContent ? { nativeContent: true } : {}),
        modelName: candidate.modelName,
        providerId: candidate.providerId,
        ...(costUsd !== null ? { costUsd } : {}),
        ...(parsed.reasoning && !parsed.nativeContent ? { reasoning: parsed.reasoning } : {}),
      }
    }), {
      signal,
      onRetry: ({ attempt, delayMs, error }) => {
        logWarn('model.retry', error, { attempt, delayMs, model: candidate.modelName, provider: candidate.providerId })
      },
    })
  }, { signal })
}

// Keep measured provider counts separate from budget.plan estimates. Missing
// detail stays unknown and reasoning is already included in output tokens.
function budgetFailureFields(receipt, response) {
  if (!receipt) return {}
  const kind = classifyResponse(response)
  logger.info('budget.result', {
    model: receipt.plan.model, effort: receipt.plan.effort, max_tokens: receipt.plan.maxTokens,
    reasoning_tokens: response.usage?.reasoningTokens ?? null,
    output_tokens: response.usage?.completionTokens ?? null,
    finish_reason: response.finishReason ?? null, classification: kind,
  })
  return ['reasoning_exhausted', 'output_truncated'].includes(kind)
    ? { budgetFailure: { ...receipt, kind } } : {}
}

async function publishStreamingActivity(event, config, { onBufferedReasoningProgress, onToolCallReady, onToolCallProgress }) {
  if (event?.type === 'reasoning_progress' && typeof onBufferedReasoningProgress === 'function') {
    await onBufferedReasoningProgress({ modelName: config.modelName })
  } else if (event?.type === 'tool_call_progress' && typeof onToolCallProgress === 'function') {
    await onToolCallProgress(normalizeModelPhaseProgress(event))
  } else if (event?.type === 'tool_call_ready' && typeof onToolCallReady === 'function') {
    // Activity is advisory. Execution waits for the complete canonical batch.
    const readyCall = canonicalStreamToolCalls([event.toolCall])[0]
    if (readyCall?.function?.name) {
      await onToolCallReady(readyCall, { index: event.index, modelName: config.modelName })
    }
  }
}

function retainInterruptedGeneration(error, { nativeContent, content, usage, config, fallbackConfig, signal }) {
  if (error?.code !== 'MODEL_REQUEST_OUTCOME_UNKNOWN' || signal?.aborted) return
  // Diagnostic text is not a confirmed response or permission to replay a call.
  const partialText = nativeContent ? content : stripEmbeddedReasoning(content)
  const partialCall = nativeContent ? null : extractTextToolCalls(partialText)
  error.partialGeneration = {
    content: partialCall?.detected ? partialCall.content : partialText,
    usage,
    modelName: config?.modelName || fallbackConfig.modelName,
    providerId: config?.providerId || fallbackConfig.providerId,
    streamed: true,
  }
}

function recordStreamingCost(config, usage, env, ownerId) {
  const cost = calculateModelCostUsd({
    providerId: config.providerId, modelName: config.modelName,
    endpointProfile: profileForConfig(config, env), usage, env,
  })
  recordUsage(config.modelName, usage, {ownerId})
  return cost
}

async function prepareStreamingCandidates({
  userId, env: runtimeEnv, modelName, modelProviderId, messages, maxTokens, singlePhysicalAttempt, fetchImpl,
}) {
  const config = assertModelConfigured(loadModelConfig(runtimeEnv))
  const selectedModel = pickAllowedModel({
    requestedModel: modelName,
    requestedProviderId: modelProviderId,
    config,
    env: runtimeEnv,
  })
  const { messages: preparedMessages, candidates } = await prepareToolLoopVision({
    messages,
    candidates: resolveModelFailoverConfigs({
      modelName: selectedModel,
      providerId: modelProviderId,
      env: runtimeEnv,
    }).map((candidate) => withOutputTokenLimit(candidate, maxTokens)),
    requiresVision: hasVisionContent(messages),
    singlePhysicalAttempt,
    supportsVision: (candidate) => profileForConfig(candidate, runtimeEnv).supportsVision,
    userId, env: runtimeEnv, fetchImpl, modelName: selectedModel,
    onAssistError: (error) => logWarn('vision.assist.tool_loop', error, { userId, modelName: selectedModel }),
  })
  return { config, preparedMessages, candidates }
}

export async function callStreamingModelWithTools({
  budgetScope,
  budgetRetry,
  shortStepRecovery,
  messages,
  maxTokens,
  tools,
  toolChoice,
  reasoningStepMaxChars,
  actionProfile,
  singlePhysicalAttempt = false,
  modelName,
  modelProviderId = '',
  userId,
  usageOwnerId = userId,
  env = getRuntimeEnv(),
  fetchImpl = fetchWithEnvProxy,
  signal,
  onTextDelta,
  onReasoningDelta,
  onBufferedReasoningProgress,
  onToolCallReady,
  onToolCallProgress,
  onFailover,
  onRetry,
  modelRequestId,
  onProviderAttempt,
} = {}) {
  const runtimeEnv = buildUserModelEnv({ userId, env })
  const { config, preparedMessages, candidates } = await prepareStreamingCandidates({
    userId, env: runtimeEnv, modelName, modelProviderId, messages, maxTokens, singlePhysicalAttempt, fetchImpl,
  })
  let activeConfig = candidates[0] || null
  let nativeContent = isNativeProviderKind(profileForConfig(activeConfig || config, runtimeEnv).kind)
  let content = ''
  let reasoningText = ''
  let toolCalls = []
  let usage = null
  let finishReason = null
  let providerReplay = null
  const startedAt = Date.now()
  let firstByteAt = null
  const textToolCallFilter = createTextToolCallDeltaFilter()
  let budgetReceipt
  let hasNativeReasoning = false
  async function* streamCandidate(candidate) {
    const profile = candidate === candidates[0] ? actionProfile : undefined
    const budgetContext = budgetScope ? await requestBudgetContext({
      config: candidate, env: runtimeEnv, scope: budgetScope, actionProfile: profile, retry: budgetRetry,
      signal, fetchImpl: fetchImpl === fetchWithEnvProxy ? globalThis.fetch : fetchImpl,
      onReceipt: receipt => { budgetReceipt = receipt },
    }) : null
    if (budgetContext && shortStepRecovery && !budgetRetry) budgetContext.override = { reduceEffort: true }
    const window = recoveryReasoningWindow(reasoningStepMaxChars, budgetContext?.capability, shortStepRecovery, runtimeEnv)
    yield* streamOpenAICompatible({
      config: candidate, messages: preparedMessages, fetchImpl, tools, toolChoice,
      reasoningStepMaxChars: shortStepRecovery === 'repetition' ? window
        : draftReasoningWindow(window, budgetContext?.capability, tools, runtimeEnv),
      actionProfile: profile, budgetContext, singlePhysicalAttempt, externalSignal: signal, env: runtimeEnv,
      modelRequestId, cacheOwnerId: usageOwnerId, onReportedModel: reported.record,
      onFirstByte: () => { if (firstByteAt === null) firstByteAt = Date.now() },
      onProviderAttempt: trackProviderAttempt,
    })
  }
  const trackProviderAttempt = createProviderAttemptTracker(candidates, typeof onProviderAttempt === 'function'
    ? attempt => onProviderAttempt(budgetReceipt ? { ...attempt, budgetSummary: budgetReceipt.plan.budgetSummary } : attempt)
    : null)
  const reported = createReportedModelTracker()

  try {
    for await (const streamed of streamWithProviderFailover(
      candidates,
      streamCandidate,
      { signal, onFailover, onRetry, singlePhysicalAttempt },
    )) {
      if (activeConfig !== streamed.config) {
        activeConfig = streamed.config
        nativeContent = isNativeProviderKind(profileForConfig(activeConfig, runtimeEnv).kind)
      }
      const event = streamed.event
      if (event?.hasReasoning) hasNativeReasoning = true
      if (event?.usage) usage = event.usage
      if (event?.finishReason) finishReason = event.finishReason
      if (event?.providerReplay) providerReplay = event.providerReplay

      if (event?.type === 'text' && event.delta) {
        const delta = String(event.delta)
        content += delta
        if (typeof onTextDelta === 'function') {
          const visibleDelta = nativeContent ? delta : textToolCallFilter.push(delta)
          if (visibleDelta) await onTextDelta(visibleDelta, { modelName: activeConfig.modelName })
        }
      } else if (event?.type === 'reasoning' && event.delta) {
        const delta = String(event.delta)
        reasoningText += delta
        if (typeof onReasoningDelta === 'function') await onReasoningDelta(delta, { modelName: activeConfig.modelName })
      } else if (event?.type === 'tool_calls') {
        toolCalls = canonicalStreamToolCalls(event.toolCalls)
      } else if (['reasoning_progress', 'tool_call_progress', 'tool_call_ready'].includes(event?.type)) {
        await publishStreamingActivity(event, activeConfig, { onBufferedReasoningProgress, onToolCallReady, onToolCallProgress })
      }
    }
  } catch (error) {
    if (error?.code === 'REASONING_RUNAWAY' && budgetReceipt && !error.unsafeToReplay) {
      const { plan, effortLevels } = budgetReceipt
      error.reasoningBudget = { model: plan.model, effort: plan.effort, maxTokens: plan.maxTokens,
        lower: effortLevels.indexOf(plan.effort) > 0 ? effortLevels[0] : null }
    }
    retainInterruptedGeneration(error, {
      nativeContent, content, usage, config: activeConfig, fallbackConfig: config, signal,
    })
    throw error
  }

  const resolvedConfig = activeConfig || config
  const resolved = streamContent(content, providerReplay, nativeContent, toolCalls)
  if (!nativeContent && typeof onTextDelta === 'function') {
    const tail = textToolCallFilter.finish({ discardProtocol: resolved.protocol })
    if (tail) await onTextDelta(tail, { modelName: resolvedConfig.modelName })
  }
  const costUsd = recordStreamingCost(resolvedConfig,usage,runtimeEnv,usageOwnerId)
  return {
    ...budgetFailureFields(budgetReceipt, { finishReason, content: resolved.text, toolCalls: resolved.calls,
      reasoning: reasoningText, hasNativeReasoning, usage }),
    content: resolved.text,
    toolCalls: resolved.calls,
    usage,
    finishReason,
    ...(providerReplay ? { providerReplay } : {}),
    ...(nativeContent ? { nativeContent: true } : {}),
    modelName: resolvedConfig.modelName,
    providerId: resolvedConfig.providerId,
    ...(costUsd !== null ? { costUsd } : {}),
    streamed: true,
    ...reported.fields(),
    reasoningChars: reasoningText.length,
    ...streamingTimingMetrics({ startedAt, firstByteAt, usage }),
    // Retained chain-of-thought for the current turn. This is delivered to the
    // client for inline display; outbound replay is governed by
    // retainReasoningForEnv ( default-on for OpenAI-compatible ).
    // Native thought is displayed through the callback, but can only be
    // replayed via its provider-bound opaque parts, never an unbound field.
    ...(reasoningText && !nativeContent ? { reasoning: reasoningText } : {}),
  }
}
