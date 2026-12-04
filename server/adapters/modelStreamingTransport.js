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
import { markContextOverflowGeneration } from './modelContextOverflow.js'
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
  throwIfModelRequestAbortedBeforeSend,
} from './modelRequestOutcome.js'
import { fetchWithEnvProxy } from './proxyFetch.js'
import { createToolArgumentProgressTracker, hasModelContentProgress } from './modelStreamProgress.js'
import { modelToolArgumentsIdleMs } from './modelStreamTiming.js'
import { createUsageTrailerReader, requestsCompatibleUsageTrailer } from './modelStreamUsageTrailer.js'
import { mergeCumulativeUsage } from './modelUsage.js'
import { createReasoningLoopDetector } from './reasoningLoopDetector.js'

function reasoningLimitFor({ env, tools, toolChoice }) {
  const executionWithTools = Array.isArray(tools)
    && tools.length > 0
    && String(toolChoice || '').toLowerCase() !== 'none'
  const configured = executionWithTools
    ? (env?.MODEL_EXECUTION_REASONING_MAX_CHARS ?? env?.MODEL_REASONING_MAX_CHARS)
    : env?.MODEL_REASONING_MAX_CHARS
  const raw = Number(configured)
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0
}

function reasoningLimitError(limit, { native = false } = {}) {
  const suffix = native
    ? ''
    : '通常是信息不足导致模型反复兜圈子（例如工具持续失败）。可以换一个非推理模型，或把任务拆小后重试。'
  const error = new Error(
    `模型思考超过 ${Math.round(limit / 1000)}k 字仍未给出正文，已中止以避免继续消耗资源。${suffix}`,
  )
  error.code = 'REASONING_RUNAWAY'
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

async function abortRunawayReasoning({ reader, controller, limit, native, error: explicitError = null }) {
  const error = explicitError || reasoningLimitError(limit, { native })
  try { await reader.cancel(error) } catch { /* best effort */ }
  controller.abort(error)
  throw error
}

function createReasoningGuard({ env, tools, toolChoice, reader, controller }) {
  const charLimit = reasoningLimitFor({ env, tools, toolChoice })
  const loopDetector = String(env?.MODEL_REASONING_LOOP_DETECTION || '').trim() === '0'
    ? null
    : createReasoningLoopDetector()
  let reasoningChars = 0
  return {
    disarm() {
      loopDetector?.disarm()
    },
    async observe(delta, { native = false } = {}) {
      if (!delta) return
      reasoningChars += delta.length
      const loopHit = loopDetector?.observe(delta)
      if (loopHit?.detected) {
        await abortRunawayReasoning({
          reader, controller, native, error: reasoningLoopError(loopHit, { native }),
        })
      }
      if (charLimit > 0 && reasoningChars > charLimit) {
        await abortRunawayReasoning({ reader, controller, limit: charLimit, native })
      }
    },
  }
}

function* consumeNativeFrameWithProgress(chunk, state, argumentProgress, recordProgress, announcedToolIndexes) {
  const events = consumeNativeProviderStreamPayload(chunk, state)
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

async function* consumeStreamingResponse({
  response,
  profile,
  providerRequest,
  providerAdapter,
  onFirstByte,
  env,
  tools,
  toolChoice,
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
  const reasoningGuard = createReasoningGuard({ env, tools, toolChoice, reader, controller })
  let finishReason = null
  let lastUsage = null
  let sawProviderEvent = false
  let sawTerminal = false
  let generationObserved = false
  const argumentProgress = createToolArgumentProgressTracker()
  const recordProgress = (kind) => armTimer('idle', kind === 'tool_arguments'
    ? modelToolArgumentsIdleMs(profile.timeouts.idleMs) : profile.timeouts.idleMs)
  const usageTrailer = createUsageTrailerReader(reader, controller.signal)
  const lines = readModelSseLines(reader, { onFirstByte, onChunk: usageTrailer.onChunk })
  for await (const decoded of readModelStreamFrames(lines)) {
    sawProviderEvent = true
    if (decoded.done) {
      if (nativeStreamState) {
        yield* finishNativeProviderStream(nativeStreamState, { requireFinishReason: true })
        return
      }
      yield compatibleFinalEvent(toolCallAcc, finishReason, lastUsage)
      return
    }
    const chunk = decoded.data
    const responseError = extractModelResponseError(chunk)
    if (responseError) {
      const reportedUsage = responseError.usage || lastUsage
      if (reportedUsage) {
        responseError.usage = reportedUsage
        yield { type: 'usage', usage: reportedUsage }
      }
      if (generationObserved || Number(reportedUsage?.completionTokens) > 0) markContextOverflowGeneration(responseError)
      throw responseError
    }
    if (nativeStreamState) {
      const nativeEvents = consumeNativeFrameWithProgress(chunk, nativeStreamState, argumentProgress, recordProgress, announcedToolIndexes)
      for (const event of nativeEvents) {
        if ((['text', 'reasoning'].includes(event.type) && String(event.delta || '').length > 0)
          || ['tool_call_ready', 'tool_call_progress', 'tool_calls'].includes(event.type)) generationObserved = true
        if ((event.type === 'text' && String(event.delta || '').length > 0)
          || ['tool_call_ready', 'tool_call_progress', 'tool_calls'].includes(event.type)) reasoningGuard.disarm()
        if (event.type === 'reasoning' && event.delta) await reasoningGuard.observe(event.delta, { native: true })
        yield event
      }
      if (nativeStreamState.finished) return
      continue
    }
    const frame = normalizeCompatibleModelStreamPayload(chunk, compatibleStreamState)
    if (frame.text?.length || frame.reasoning?.length || frame.toolCallDeltas.length) generationObserved = true
    if (hasModelContentProgress(frame.text) || hasModelContentProgress(frame.reasoning)) recordProgress()
    // Gateways may repeat the cumulative usage on many chunks; a usage event
    // is a snapshot of the whole response, emitted only when it grows.
    const chunkUsage = mergeCumulativeUsage(lastUsage, extractUsage(chunk))
    if (chunkUsage && chunkUsage !== lastUsage) {
      lastUsage = chunkUsage
      yield { type: 'usage', usage: chunkUsage }
    }
    if (frame.finishReason) finishReason = frame.finishReason
    if (frame.reasoning) {
      await reasoningGuard.observe(frame.reasoning, { native: false })
      yield { type: 'reasoning', delta: frame.reasoning }
    }
    if (frame.text) {
      reasoningGuard.disarm()
      yield { type: 'text', delta: frame.text }
    }
    if (frame.toolCallDeltas.length > 0) reasoningGuard.disarm()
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
  if (!sawProviderEvent) {
    const error = new Error('模型流在返回任何有效事件前已结束。')
    error.code = 'MODEL_STREAM_TRUNCATED'
    throw error
  }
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
  const text = await response.text()
  let data
  try { data = text ? JSON.parse(text) : null } catch { data = { raw: text } }
  throw modelHttpResponseError(data, response, text)
}

/** Provider streaming boundary: transport deadlines, frames and tool assembly. */
export async function* streamModelProviderEvents({
  config,
  messages,
  buildRequest,
  fetchImpl = fetchWithEnvProxy,
  tools,
  toolChoice,
  externalSignal,
  env = process.env,
  onFirstByte = null,
  onProviderAttempt = null,
  modelRequestId = null,
}) {
  if (typeof buildRequest !== 'function') {
    throw new TypeError('streamModelProviderEvents requires buildRequest')
  }

  const profile = profileForConfig(config, env)
  let requestStarted = false
  const guardedFetch = (url, init) => fetchModelOutbound(url, init, {
    config,
    fetchImpl,
    onRequestStart: () => {
      throwIfModelRequestAbortedBeforeSend(externalSignal)
      requestStarted = true
    },
  })
  if (!profile.supportsStreaming) {
    yield* requestNonStreamingAsEvents({
      config,
      messages,
      fetchImpl: guardedFetch,
      tools,
      toolChoice,
      externalSignal,
      env,
      profile,
      onFirstByte,
      onProviderAttempt,
      modelRequestId,
      getRequestStarted: () => requestStarted,
      buildRequest,
      createTimeoutError: modelTimeoutError,
    })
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

  let onExternalAbort = null
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort()
    else {
      onExternalAbort = () => controller.abort()
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  let responseReceived = false
  try {
    const response = await guardedFetch(url, { ...init, signal: controller.signal })
    responseReceived = true
    await assertStreamingResponseOk(response)

    yield* consumeStreamingResponse({
      response,
      profile,
      providerRequest,
      providerAdapter,
      onFirstByte,
      env,
      tools,
      toolChoice,
      controller,
      armTimer,
      clearTimer,
    })
  } catch (error) {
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
        requestStarted,
      })
    }
    throw modelRequestOutcomeUnknown(redactModelError(error, config), {
      modelRequestId,
      phase: timedOutPhase || (responseReceived ? 'response' : 'request'),
      responseReceived,
      externalAborted: externalSignal?.aborted === true,
      requestStarted,
    })
  } finally {
    clearTimer()
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}
