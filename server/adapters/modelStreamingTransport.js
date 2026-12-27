import { parseModelResponseBody, readModelResponseText } from './modelResponseBody.js'
import { getProviderReplayContext } from './providerReplayState.js'
import { getModelWireDiagnostics } from './modelWireDiagnostics.js'

import {
  consumeNativeProviderStreamPayload,
  createNativeProviderStreamState,
  finishNativeProviderStream,
  getNativeProviderRequestAdapter,
  NATIVE_PROVIDER_KINDS,
} from './nativeModelProviders.js'
import {
  extractModelResponseError,
  extractUsage,
  modelHttpResponseError,
} from './modelProviderResponse.js'
import { markContextOverflowGeneration, providerPayloadCarriesGeneration } from './modelContextOverflow.js'
import { requestNonStreamingAsEvents } from './modelNonStreaming.js'
import {
  createCompatibleModelStreamState,
  normalizeCompatibleModelStreamPayload,
  readJsonModelResponseEvents,
  readModelSseLines,
  readModelStreamFrames,
} from './modelResponseStream.js'
import {
  fetchModelOutbound,
  modelTimeoutError,
  profileForConfig,
} from './modelEndpoint.js'
import { redactModelError } from './modelProxyErrors.js'
import {
  modelRequestOutcomeUnknown,
  reconcileRedirectedModelFailure, throwIfModelRequestAbortedBeforeSend,
} from './modelRequestOutcome.js'
import { fetchWithEnvProxy } from './proxyFetch.js'
import { createToolArgumentProgressTracker, hasModelContentProgress } from './modelStreamProgress.js'
import { modelToolArgumentsIdleMs } from './modelStreamTiming.js'
import { createUsageTrailerReader, requestsCompatibleUsageTrailer } from './modelStreamUsageTrailer.js'
import { mergeCumulativeUsage } from './modelUsage.js'
import { createReasoningLoopDetector } from './reasoningLoopDetector.js'
import { cancelOpenReader, createExecutionShortStepStopper, isExecutionShortStepStop } from './modelShortStepStop.js'

const BUFFERED_REASONING_PROGRESS_INTERVAL_MS = 1000

function hasExecutionTools(tools, toolChoice) {
  return Array.isArray(tools) && tools.length > 0 && String(toolChoice || '').toLowerCase() !== 'none'
}

function reasoningLimitFor({ env, tools, toolChoice }) {
  const configured = hasExecutionTools(tools, toolChoice)
    ? (env?.MODEL_EXECUTION_REASONING_MAX_CHARS ?? env?.MODEL_REASONING_MAX_CHARS)
    : env?.MODEL_REASONING_MAX_CHARS
  const raw = Number(configured)
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0
}

function reasoningLimitError({ limit, reasoningChars, hadOutput }) {
  const state = hadOutput ? '本次请求已有正文或工具调用开始，但未取到可确认的完整结果。'
    : '本次请求仍未输出正文或开始工具调用。'
  const error = new Error(`模型推理达到硬上限（${limit} 字符，已收到 ${reasoningChars} 字符），已停止。${state}`)
  error.code = 'REASONING_RUNAWAY'
  error.reasoningHardLimit = true
  error.reasoningLimitChars = limit
  error.reasoningChars = reasoningChars
  error.reasoningHadOutput = hadOutput
  return error
}

function reasoningLoopError(detection, { native = false } = {}) {
  const suffix = native
    ? ''
    : '模型在思考阶段陷入重复循环，已提前中止以避免长时间空转。'
  const error = new Error(
    `模型思考在第 ${detection.totalReasoningChars} 字触发重复循环早停（${detection.kind}）。${suffix}`,
  )
  error.code = 'REASONING_RUNAWAY'
  error.reasoningLoopDetected = true
  error.reasoningLoopKind = detection.kind
  error.reasoningChars = detection.totalReasoningChars
  return error
}

async function abortRunawayReasoning({ reader, controller, error }) {
  // A hung provider cancellation must not defeat the hard reasoning ceiling.
  // Only confirmed local reader cancellation keeps the known-stop path.
  const cancelled = await cancelOpenReader(reader, error, controller.signal, { timeoutMs: 250 })
  if (controller.signal.aborted) throw controller.signal.reason
  if (!cancelled) {
    const unconfirmed = Object.assign(new Error('Model reasoning stop could not be confirmed; no complete result was verified.'), {
      code: 'MODEL_STREAM_REASONING_STOP_UNCONFIRMED', retryable: false,
    })
    controller.abort(unconfirmed)
    throw unconfirmed
  }
  controller.abort(error)
  throw error
}

function createReasoningGuard({ env, tools, toolChoice, reader, controller, shortStepStopper, reasoningStepMaxChars, drainQueued }) {
  const charLimit = reasoningLimitFor({ env, tools, toolChoice })
  const loopDetector = String(env?.MODEL_REASONING_LOOP_DETECTION || '').trim() === '0'
    ? null
    : createReasoningLoopDetector()
  let reasoningChars = 0
  let hadOutput = false
  let pendingReasoning = shortStepStopper && (!charLimit || reasoningStepMaxChars < charLimit) ? [] : null
  let pendingLoop = null
  let lastBufferedProgressAt = -Infinity
  // Gateways may buffer a complete response, then deliver it in multiple
  // HTTP chunks. Finish the in-flight frame before deciding to cancel.
  let deadline = 0
  let extraBytes = 0
  let partial = false
  const stop = () => shortStepStopper.stop(reader, reasoningStepMaxChars, { partialFrame: partial, loopError: pendingLoop })
  return {
    get shortStepActive() { return pendingReasoning !== null },
    async readChunk() {
      if (!deadline || !pendingReasoning) return reader.read()
      const remaining = deadline - performance.now()
      if (remaining <= 0 || extraBytes >= 256 * 1024) return stop()
      let timer
      try {
        const timeout = new Promise(resolve => { timer = setTimeout(resolve, remaining) })
        const chunk = await Promise.race([reader.read(), timeout])
        if (!chunk) return stop()
        extraBytes += chunk.value?.byteLength || 0
        return chunk
      } finally {
        clearTimeout(timer)
      }
    },
    async endReadBatch(partialFrame) {
      if (pendingReasoning && (pendingLoop || reasoningChars >= reasoningStepMaxChars)) {
        partial = partialFrame
        if (partial || (drainQueued && !pendingLoop)) {
          if (!deadline) deadline = performance.now() + 250
          return
        }
        await stop()
      }
    },
    commit(progress, actionable = progress) {
      hadOutput ||= actionable
      if (actionable) loopDetector?.disarm()
      return pendingReasoning !== null && progress
    },
    async *disarmShortStep() {
      // A terminal frame ends staging, but only real output resolves a detected loop.
      if (pendingLoop && !hadOutput) throw pendingLoop
      const pending = pendingReasoning
      pendingReasoning = null
      pendingLoop = null
      if (pending) yield* pending
    },
    async *observe(event, { native = false, commitsStep = false } = {}) {
      const { delta } = event
      if (delta) {
        reasoningChars += delta.length
        const loopHit = !pendingLoop && loopDetector?.observe(delta)
        if (loopHit?.detected) {
          const error = reasoningLoopError(loopHit, { native })
          error.retryable = false
          // Decide only after parsing the rest of this read. It may already
          // contain the answer or a tool proposal, including partial arguments.
          if (pendingReasoning) pendingLoop = error
          else await abortRunawayReasoning({ reader, controller, error })
        }
        // While staging, endReadBatch owns the decision. Text or a tool start
        // later in that batch commits the buffered response. Further reasoning
        // after disarming still counts against the ordinary hard cap.
        if (!pendingReasoning && !commitsStep && charLimit > 0 && reasoningChars > charLimit) {
          await abortRunawayReasoning({ reader, controller,
            error: reasoningLimitError({ limit: charLimit, reasoningChars, hadOutput }),
          })
        }
        if (pendingReasoning) {
          pendingReasoning.push(event)
          // Report only real, rate-limited activity without releasing staged text.
          const timestamp = hasModelContentProgress(delta) ? performance.now() : null
          if (timestamp !== null && timestamp - lastBufferedProgressAt >= BUFFERED_REASONING_PROGRESS_INTERVAL_MS) {
            lastBufferedProgressAt = timestamp
            yield { type: 'reasoning_progress' }
          } else if (pendingReasoning.length === 1) {
            // Even a blank first delta must still block transport retry/failover.
            yield { type: 'reasoning_started' }
          }
          return
        }
      }
      yield event
    },
  }
}

function hasToolStart(call) {
  return Boolean(call?.id || call?.name || call?.function?.name || call?.arguments || call?.function?.arguments)
}

function shortStepStopperForRequest({ profile, providerAdapter, tools, toolChoice, reasoningStepMaxChars }, controller, externalSignal) {
  // A custom adapter may hide pending arguments until it emits a complete call.
  return !providerAdapter && profile.supportsTools && hasExecutionTools(tools, toolChoice)
    && Number.isSafeInteger(reasoningStepMaxChars) && reasoningStepMaxChars > 0
    ? createExecutionShortStepStopper(controller, externalSignal) : null
}

function nativeFrameHasActionableOutput(state, events) {
  return (state.toolCalls instanceof Map && [...state.toolCalls.values()].some(hasToolStart))
    || events.some((event) => ['tool_call_ready', 'tool_call_progress', 'tool_calls'].includes(event.type)
      || (event.type === 'text' && Boolean(event.delta)))
}

function* consumeNativeFrameWithProgress(events, state, argumentProgress, recordProgress, announcedToolIndexes) {
  // Built-in native adapters retain partial arguments in their stream state;
  // waiting for tool_call_ready would hide progress until the JSON is complete.
  if (state.toolCalls instanceof Map) {
    for (const [index, call] of state.toolCalls) {
      if (announcedToolIndexes && !announcedToolIndexes.has(index) && (call?.id || call?.function?.name || call?.name)) {
        announcedToolIndexes.add(index)
        recordProgress('tool_arguments')
      }
      const progress = argumentProgress(call, index)
      if (progress) { recordProgress('tool_arguments'); yield progress }
    }
  }
  for (const event of events) {
    if (['text', 'reasoning'].includes(event.type) && hasModelContentProgress(event.delta)) recordProgress()
    if (event.type === 'tool_call_ready') {
      const progress = argumentProgress(event.toolCall, event.index)
      if (progress) { recordProgress('tool_arguments'); yield progress }
    }
    yield event
  }
}

function compatibleFinalEvent(toolCallAcc, finishReason, usage) {
  if (toolCallAcc.size === 0) return { type: 'finish', finishReason: finishReason || 'stop', usage }
  return {
    type: 'tool_calls',
    toolCalls: [...toolCallAcc.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value),
    finishReason: finishReason || 'tool_calls', usage,
  }
}

function verifyStreamTerminal({ sawProviderEvent, trackedRequest, sawTerminal }) {
  if (sawProviderEvent && (!trackedRequest || sawTerminal)) return
  const error = new Error(sawProviderEvent ? '模型流在返回可核实的终止事件前已结束。' : '模型流在返回任何有效事件前已结束。')
  error.code = 'MODEL_STREAM_TRUNCATED'
  throw error
}

function streamResponseFailure(chunk, lastUsage, generation) {
  const error = extractModelResponseError(chunk)
  if (!error) return null
  const usage = error.usage || lastUsage
  if (usage) error.usage = usage
  generation.observed ||= Number(usage?.completionTokens) > 0 || Number(usage?.reasoningTokens) > 0
  if (generation.observed) markContextOverflowGeneration(error)
  return error
}

async function* consumeStreamingResponse({
  drainQueued,
  response,
  profile,
  providerRequest,
  providerAdapter,
  onFirstByte, onReportedModel, generation,
  env,
  tools,
  toolChoice,
  shortStepStopper,
  reasoningStepMaxChars,
  trackedRequest,
  controller,
  armTimer,
  clearTimer,
}) {
  const jsonEvents = await readJsonModelResponseEvents(response, profile, {
    onFirstByte,
    providerRequest,
  })
  if (jsonEvents) {
    yield* jsonEvents
    return
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('无法读取流式响应')
  const toolCallAcc = new Map()
  const readyToolCallIndexes = new Set()
  const announcedToolIndexes = new Set()
  const nativeStreamState = providerAdapter || NATIVE_PROVIDER_KINDS.has(profile.kind)
    ? createNativeProviderStreamState(profile.kind, providerAdapter, getProviderReplayContext(providerRequest))
    : null
  const compatibleStreamState = createCompatibleModelStreamState()
  const reasoningGuard = createReasoningGuard({ env, tools, toolChoice, reader, controller, shortStepStopper, reasoningStepMaxChars, drainQueued })
  let finishReason = null
  let lastUsage = null
  let sawProviderEvent = false
  let sawTerminal = false
  const argumentProgress = createToolArgumentProgressTracker()
  const recordProgress = (kind) => armTimer('idle', kind === 'tool_arguments'
    ? modelToolArgumentsIdleMs(profile.timeouts.idleMs) : profile.timeouts.idleMs)
  const usageTrailer = createUsageTrailerReader(reader, controller.signal)
  const lines = readModelSseLines(reader, { onFirstByte, onChunk: usageTrailer.onChunk,
    includeReadBatchBoundaries: reasoningGuard.shortStepActive, readChunk: reasoningGuard.readChunk })
  for await (const decoded of readModelStreamFrames(lines, { onReadBatchEnd: reasoningGuard.endReadBatch })) {
    sawProviderEvent = true
    if (decoded.done) {
      const finalEvents = nativeStreamState
        ? finishNativeProviderStream(nativeStreamState, { requireFinishReason: true })
        : [compatibleFinalEvent(toolCallAcc, finishReason, lastUsage)]
      yield* reasoningGuard.disarmShortStep()
      yield* finalEvents
      return
    }
    const chunk = decoded.data
    generation.observed ||= providerPayloadCarriesGeneration(chunk)
    onReportedModel?.(chunk?.model ?? chunk?.message?.model ?? chunk?.response?.model)
    const responseError = streamResponseFailure(chunk, lastUsage, generation)
    if (responseError) {
      if (responseError.usage) yield { type: 'usage', usage: responseError.usage }
      throw responseError
    }
    if (nativeStreamState) {
      const events = consumeNativeProviderStreamPayload(chunk, nativeStreamState)
      const actionable = nativeFrameHasActionableOutput(nativeStreamState, events)
      generation.observed ||= actionable
      const terminal = Boolean(nativeStreamState.finished || nativeStreamState.finishReason)
        || events.some(event => event.type === 'finish')
      const commitsStep = reasoningGuard.commit(actionable || terminal, actionable)
      if (commitsStep) {
        yield* reasoningGuard.disarmShortStep()
      }
      const nativeEvents = consumeNativeFrameWithProgress(events, nativeStreamState, argumentProgress, recordProgress, announcedToolIndexes)
      for (const event of nativeEvents) {
        if ((['text', 'reasoning'].includes(event.type) && String(event.delta || '').length > 0)
          || ['tool_call_ready', 'tool_call_progress', 'tool_calls'].includes(event.type)
          || Number(event.usage?.completionTokens) > 0 || Number(event.usage?.reasoningTokens) > 0) generation.observed = true
        if (event.type === 'reasoning' && event.delta) yield* reasoningGuard.observe(event, { native: true, commitsStep })
        else yield event
      }
      if (nativeStreamState.finished) return
      continue
    }
    const frame = normalizeCompatibleModelStreamPayload(chunk, compatibleStreamState)
    generation.observed ||= Boolean(frame.text?.length || frame.reasoning?.length || frame.toolCallDeltas.length)
    if (hasModelContentProgress(frame.text) || hasModelContentProgress(frame.reasoning)) recordProgress()
    const commitsStep = reasoningGuard.commit(Boolean(frame.text || frame.toolCallDeltas.some(hasToolStart)))
    if (commitsStep || (reasoningGuard.shortStepActive && frame.terminal)) {
      yield* reasoningGuard.disarmShortStep()
    }
    // Gateways may repeat the cumulative usage on many chunks; a usage event
    // is a snapshot of the whole response, emitted only when it grows.
    const chunkUsage = mergeCumulativeUsage(lastUsage, extractUsage(chunk))
    if (chunkUsage && chunkUsage !== lastUsage) {
      lastUsage = chunkUsage
      yield { type: 'usage', usage: chunkUsage }
    }
    if (frame.finishReason) finishReason = frame.finishReason
    if (frame.reasoning) yield* reasoningGuard.observe({ type: 'reasoning', delta: frame.reasoning }, { commitsStep })
    if (frame.text) yield { type: 'text', delta: frame.text }
    for (const delta of frame.toolCallDeltas) {
      const index = delta.index ?? 0
      const existing = toolCallAcc.get(index) || { id: '', name: '', arguments: '' }
      if (delta.id) existing.id = delta.id
      if (delta.name) existing.name = delta.name
      if (delta.argumentsMode === 'replace') existing.arguments = delta.arguments
      else if (delta.arguments) existing.arguments += delta.arguments
      if (!existing.id && existing.name) existing.id = `call-${index}-${existing.name}`
      toolCallAcc.set(index, existing)
      if (!announcedToolIndexes.has(index) && (existing.id || existing.name)) {
        announcedToolIndexes.add(index)
        recordProgress('tool_arguments')
      }
      const progress = argumentProgress(existing, index)
      if (progress) { recordProgress('tool_arguments'); yield progress }
      if (!readyToolCallIndexes.has(index) && existing.name && existing.arguments.trim()) {
        try {
          JSON.parse(existing.arguments)
          readyToolCallIndexes.add(index)
          yield { type: 'tool_call_ready', toolCall: { ...existing }, index }
        } catch { /* arguments are still partial */ }
      }
    }
    if (frame.terminal) {
      sawTerminal = true
      clearTimer()
      if (!lastUsage && requestsCompatibleUsageTrailer(providerRequest, chunk)) {
        lastUsage = await usageTrailer.read(lines)
        if (lastUsage) yield { type: 'usage', usage: lastUsage }
      }
      break
    }
  }
  verifyStreamTerminal({ sawProviderEvent, trackedRequest, sawTerminal })
  yield* reasoningGuard.disarmShortStep()
  if (nativeStreamState) {
    for (const event of finishNativeProviderStream(nativeStreamState)) {
      yield sawTerminal || !['tool_calls', 'finish'].includes(event?.type)
        ? event
        : { ...event, finishReason: 'truncated' }
    }
    return
  }
  yield compatibleFinalEvent(toolCallAcc, sawTerminal ? finishReason : 'truncated', lastUsage)
}

/** Preserve upstream diagnostics without confusing an HTTP failure with EOF. */
async function assertStreamingResponseOk(response) {
  if (response.ok) return
  const text = await readModelResponseText(response)
  throw modelHttpResponseError(parseModelResponseBody(text, response), response, text)
}

function bindStreamAbort(externalSignal, controller) {
  const abort = () => controller.abort()
  if (externalSignal?.aborted) abort()
  else externalSignal?.addEventListener('abort', abort, { once: true })
  return () => externalSignal?.removeEventListener('abort', abort)
}

function createStreamingOutboundTracker({ config, fetchImpl, singlePhysicalAttempt, externalSignal }) {
  let requestStarted = false
  let followedModelSubmission = false
  const guardedFetch = (url, init) => {
    let hops = 0
    const submittingModelRequest = String(init?.method || '').toUpperCase() === 'POST'
    return fetchModelOutbound(url, init, {
      config, fetchImpl, maxRedirects: singlePhysicalAttempt === true ? 0 : undefined,
      onRequestStart: () => {
        throwIfModelRequestAbortedBeforeSend(externalSignal)
        requestStarted = true
        hops += 1
        followedModelSubmission = submittingModelRequest && hops > 1
      },
    })
  }
  return { guardedFetch, getRequestStarted: () => requestStarted,
    reconcileFollowupFailure: (error, responseReceived) => reconcileRedirectedModelFailure(error, responseReceived && followedModelSubmission) }
}

async function* trackedNonStreamingResponse(options, reconcileFollowupFailure) {
  try { yield* requestNonStreamingAsEvents(options) }
  catch (error) {
    const reconciled = reconcileFollowupFailure(error, true)
    if (reconciled === error) throw error
    throw modelRequestOutcomeUnknown(redactModelError(reconciled, options.config), {
      modelRequestId: options.modelRequestId, phase: 'response', responseReceived: true,
      requestStarted: options.getRequestStarted(), externalAborted: options.externalSignal?.aborted === true,
    })
  }
}

/** Provider streaming boundary: transport deadlines, frames and tool assembly. */
export async function* streamModelProviderEvents({
  budgetContext,
  config,
  messages,
  buildRequest,
  fetchImpl = fetchWithEnvProxy,
  tools,
  toolChoice,
  reasoningStepMaxChars,
  singlePhysicalAttempt = false,
  externalSignal,
  env = process.env,
  onFirstByte = null, onReportedModel = null,
  onProviderAttempt = null,
  modelRequestId = null,
}) {
  if (typeof buildRequest !== 'function') {
    throw new TypeError('streamModelProviderEvents requires buildRequest')
  }

  const profile = profileForConfig(config, env)
  const { guardedFetch, getRequestStarted, reconcileFollowupFailure } = createStreamingOutboundTracker({
    config, fetchImpl, singlePhysicalAttempt, externalSignal,
  })
  if (!profile.supportsStreaming) {
    yield* trackedNonStreamingResponse({
      config, messages, fetchImpl: guardedFetch, tools, toolChoice, externalSignal, env,
      profile, onFirstByte, onProviderAttempt, modelRequestId, getRequestStarted,
      buildRequest, createTimeoutError: modelTimeoutError,
    }, reconcileFollowupFailure)
    return
  }

  const providerRequest = buildRequest({
    config,
    messages,
    stream: true,
    tools,
    toolChoice,
    profile,
    modelRequestId,
    env,
  })
  const { url, init } = providerRequest
  const providerAdapter = getNativeProviderRequestAdapter(providerRequest)
  throwIfModelRequestAbortedBeforeSend(externalSignal)
  if (typeof onProviderAttempt === 'function') {
    await onProviderAttempt({ config, profile, requestUrl: url, wireDiagnostics: getModelWireDiagnostics(providerRequest) })
  }
  throwIfModelRequestAbortedBeforeSend(externalSignal)
  const controller = new AbortController()
  const shortStepStopper = shortStepStopperForRequest(
    { profile, providerAdapter, tools, toolChoice, reasoningStepMaxChars }, controller, externalSignal,
  )

  let timedOutPhase = null
  let timeoutMs = 0
  let timer = null
  const clearTimer = () => {
    if (!timer) return
    clearTimeout(timer)
    timer = null
  }
  const armTimer = (phase, ms) => {
    clearTimer()
    timeoutMs = ms
    timer = setTimeout(() => {
      timedOutPhase = phase
      controller.abort()
    }, ms)
  }

  armTimer('first_token', profile.timeouts.firstTokenMs)

  const releaseExternalAbort = bindStreamAbort(externalSignal, controller)

  let responseReceived = false
  const generation = { observed: false }
  try {
    const response = await guardedFetch(url, { ...init, signal: controller.signal })
    responseReceived = true
    await assertStreamingResponseOk(response)

    yield* consumeStreamingResponse({
      drainQueued: Boolean(budgetContext),
      response,
      profile,
      providerRequest,
      providerAdapter,
      onFirstByte, onReportedModel, generation,
      env,
      tools,
      toolChoice,
      shortStepStopper,
      reasoningStepMaxChars,
      trackedRequest: Boolean(String(modelRequestId || '').trim()),
      controller,
      armTimer,
      clearTimer,
    })
  } catch (failure) {
    const error = shortStepStopper ? shortStepStopper.confirm(failure) : failure
    if (isExecutionShortStepStop(error)) throw error
    if (error?.name === 'AbortError' && !externalSignal?.aborted) {
      const phase = timedOutPhase || 'request'
      const hint = phase === 'first_token'
        ? `模型 ${Math.round(timeoutMs / 1000)} 秒内没有返回第一个字。本地模型首次加载权重较慢，可尝试调大超时或先用 ollama run 预热模型。`
        : `模型输出中断超过 ${Math.round(timeoutMs / 1000)} 秒，判定为连接已失效。`
      const timeoutError = modelTimeoutError(hint, { phase, timeoutMs })
      timeoutError.cause = error
      throw modelRequestOutcomeUnknown(timeoutError, {
        modelRequestId,
        phase,
        responseReceived,
        requestStarted: getRequestStarted(),
        generationObserved: generation.observed,
      })
    }
    const reconciled = reconcileFollowupFailure(error, responseReceived)
    throw modelRequestOutcomeUnknown(redactModelError(reconciled, config), {
      modelRequestId,
      phase: timedOutPhase || (responseReceived ? 'response' : 'request'),
      responseReceived,
      externalAborted: externalSignal?.aborted === true,
      requestStarted: getRequestStarted(),
      generationObserved: generation.observed,
    })
  } finally {
    clearTimer()
    releaseExternalAbort()
  }
}
