import { modelContextDiagnosticsSchema } from '../../../shared/modelContextDiagnostics.js'
import { createHash } from 'node:crypto'
import { modelWireDiagnosticsSchema } from '../../../shared/modelWireDiagnostics.js'
import { normalizeOptionalUsageNumber } from '../../../shared/modelUsage.js'
import { modelContextUsageSchema } from '../../../shared/modelContextUsage.js'
import { createStreamingTextTokenCounter } from '../../../shared/textTokenEstimate.js'
import { logWarn } from '../../utils/logger.js'
import { estimateContextTokens } from '../contextCompactionMetrics.js'
import { describeRuntimePrompt } from '../promptPrefixFingerprint.js'

const durableObservers = new WeakSet()
const previousWireByState = new WeakMap()

/** Host event stores are not optional observers: their failures must still stop execution. */
export function requireContextDiagnosticDurability(observer) {
  durableObservers.add(observer)
  return observer
}

function warnUnavailable(warn, stage) {
  // Diagnostic failures may contain prompt data; never log the original error.
  try {
    warn('loop.context_diagnostics', new Error('Optional context diagnostics unavailable'), { stage })
  } catch { /* a logging observer cannot own model execution */ }
}

export async function emitContextPreparation(state, tools, {
  describe = describeRuntimePrompt,
  warn = logWarn,
} = {}) {
  let observation
  try {
    observation = describe({ messages: state.convo, tools, previous: state.runtimePromptFingerprint })
    const parsed = modelContextDiagnosticsSchema.safeParse(observation?.diagnostics)
    if (!parsed.success) throw new Error('Invalid diagnostic shape')
    observation = { ...observation, diagnostics: parsed.data }
  } catch {
    state.runtimePromptFingerprint = null
    warnUnavailable(warn, 'prepare')
    return
  }
  state.runtimePromptFingerprint = observation.snapshot
  const observer = state.onModelPhase
  if (typeof observer !== 'function') return
  try {
    await observer({ phase: 'context_prepared', iteration: state.iter, contextDiagnostics: observation.diagnostics })
  } catch (error) {
    if (durableObservers.has(observer) || error?.name === 'AbortError') throw error
    warnUnavailable(warn, 'observe')
  }
}

export function optionalContextDiagnostics(value) {
  const parsed = modelContextDiagnosticsSchema.safeParse(value)
  if (parsed.success) return parsed.data
  warnUnavailable(logWarn, 'event_schema')
  return null
}

export function optionalWireDiagnostics(value) {
  const parsed = modelWireDiagnosticsSchema.safeParse(value)
  if (parsed.success) return parsed.data
  warnUnavailable(logWarn, 'wire_schema')
  return null
}

/** Called only after the durable physical-attempt fence has succeeded, before fetch. */
export async function emitWirePreparation(state, { wireDiagnostics, modelRequestId, physicalAttempt, configRevision, contextUsage, budgetSummary } = {}, { warn = logWarn } = {}) {
  let current = optionalWireDiagnostics(wireDiagnostics)
  if (!current) return
  if (Number.isSafeInteger(configRevision) && configRevision > 0 && current.configFingerprint) {
    current = { ...current, configFingerprint: createHash('sha256').update(JSON.stringify({
      wireConfig: current.configFingerprint, bindingRevision: configRevision,
    })).digest('hex') }
  }
  const previous = previousWireByState.get(state)
  const comparable = Boolean(current.available && previous?.available && current.identityComparable && previous.identityComparable
    && ['ownerScopeFingerprint', 'endpointFingerprint', 'modelFingerprint', 'configFingerprint']
      .every((key) => current[key] && current[key] === previous[key]))
  const prefixComparable = comparable && current.prefixFingerprint !== null && previous.prefixFingerprint !== null
  const observation = { ...current, prefixComparable,
    prefixChanged: prefixComparable ? current.prefixFingerprint !== previous.prefixFingerprint : null,
    toolsChanged: comparable ? current.toolsFingerprint !== previous.toolsFingerprint : null,
    bodyChanged: comparable ? current.bodyFingerprint !== previous.bodyFingerprint : null }
  previousWireByState.set(state, current)
  if (typeof state.onModelPhase !== 'function') return
  try {
    await state.onModelPhase({ phase: 'wire_prepared', iteration: state.iter, modelRequestId, physicalAttempt,
      wireDiagnostics: observation, ...(contextUsage ? { contextUsage } : {}),
      ...(budgetSummary ? { budgetSummary: budgetSummary.slice(0, 1000) } : {}) })
  } catch (error) {
    if (durableObservers.has(state.onModelPhase) || error?.name === 'AbortError') {
      try { error.retryable = false; error.modelRequestOutcome = 'not_sent'; error.unsafeToReplay = true } catch { /* immutable error */ }
      throw error
    }
    warnUnavailable(warn, 'wire_observe')
  }
}

const positiveUsageInt = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null)
const normalizedUsageName = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : null)

/** Reuse the assembled conversation; observing never prepares prompts or calls a model. */
function buildContextUsageObservation(state, { stage, messages = state.convo, tools = state.activeToolSpecs, inputTokens, outputEstimatedTokens } = {}) {
  const invocation = state.modelInvocation, attempt = invocation?.providerAttempts?.at(-1)
  const restored = modelContextUsageSchema.safeParse(state.modelContextUsage || state.restoredState?.requestDiagnostics?.modelContextUsage)
  const old = restored.success && ((restored.data.requestId === invocation?.id && restored.data.physicalAttempt === attempt?.sequence)
    || (!invocation && stage === 'retained')) ? restored.data : null
  const streaming = normalizeOptionalUsageNumber(outputEstimatedTokens)
  const estimated = streaming !== null && old?.inputEstimatedTokens != null
    ? old.inputEstimatedTokens : Math.max(0, Math.ceil(estimateContextTokens(messages || [], tools || [])))
  const measured = normalizeOptionalUsageNumber(inputTokens)
  const inputEstimate = stage === 'prepared'
    ? (streaming === null ? estimated : old?.inputEstimatedTokens ?? estimated)
    : old?.inputEstimatedTokens ?? null
  const actualInput = measured === null ? old?.inputTokens ?? null : Math.floor(measured)
  const modelName = normalizedUsageName(attempt?.modelName) ?? old?.modelName ?? null
  const providerId = normalizedUsageName(attempt?.providerId) ?? old?.providerId ?? null
  const configuredModelName = normalizedUsageName(state.job?.modelName)
  const configuredProviderId = normalizedUsageName(state.job?.modelProviderId)
  const primaryBinding = attempt?.failoverIndex === 0
    && (configuredProviderId === null || invocation?.providerId === configuredProviderId)
  const sameRoute = modelName === configuredModelName && (providerId === configuredProviderId || primaryBinding)
  const value = { version: 1, stage, requestId: normalizedUsageName(invocation?.id) ?? old?.requestId ?? null, physicalAttempt: positiveUsageInt(attempt?.sequence) ?? old?.physicalAttempt ?? null,
    modelName, providerId, configuredModelName, configuredProviderId, configRevision: positiveUsageInt(invocation?.configRevision) ?? old?.configRevision ?? null,
    contextWindow: invocation ? (sameRoute ? positiveUsageInt(state.contextWindow) : null) : old?.contextWindow ?? null,
    inputEstimatedTokens: inputEstimate, inputTokens: actualInput,
    retainedEstimatedTokens: streaming !== null ? Math.max(0, (actualInput ?? inputEstimate) + Math.ceil(streaming))
      : stage === 'retained' || stage === 'completed'
        ? Math.max(0, actualInput !== null && inputEstimate !== null ? actualInput + estimated - inputEstimate : estimated) : null }
  const parsed = modelContextUsageSchema.safeParse(value)
  if (!parsed.success) return null
  state.modelContextUsage = parsed.data
  return parsed.data
}

export function contextUsageObservation(state, options) {
  try { return buildContextUsageObservation(state, options) } catch { return null }
}

export function observeContextTextDeltas(state, publishText, { now = Date.now, minInterval = 1000 } = {}) {
  const count = createStreamingTextTokenCounter()
  let last = -Infinity
  return async (text, metadata) => {
    const outputEstimatedTokens = count(text)
    const result = await publishText(text, metadata)
    const time = now()
    if (text && !state.signal?.aborted && time - last >= minInterval) {
      last = time
      await publishContextUsage(state, { stage: 'prepared', outputEstimatedTokens })
    }
    return result
  }
}

export async function publishContextUsage(state, options) {
  let observation
  try { observation = contextUsageObservation(state, options) } catch { return }
  if (observation && typeof state.onModelPhase === 'function') {
    await state.onModelPhase({ phase: 'context_usage', iteration: state.iter, contextUsage: observation })
  }
}
