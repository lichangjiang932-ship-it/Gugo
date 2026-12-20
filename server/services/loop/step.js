import { projectPriorDiscovery, projectRepeatedDraftHistory } from './workMilestones.js'
import { MODEL_PROVIDER_STOP_REASON_ERROR_CODE } from '../../../shared/modelProviderStopDiagnostic.js'
import { estimateContextTokens } from '../contextCompactionMetrics.js'
import { fingerprintModelRequest } from './modelInvocationCheckpoint.js'
import { buildStreamTimeoutRecoveryGuidance, MODEL_STREAM_TIMEOUT_RECOVERY_MARKER } from '../turnStreamTimeoutRecovery.js'

function assertRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Loop model request must be an object')
  }
  return value
}

const NON_REPLAYABLE_MODEL_ERROR_CODES = new Set([
  'CHECKPOINT_FLUSH_FAILED',
  'MODEL_BUDGET_EXCEEDED',
  'MODEL_REQUEST_CONTEXT_DRIFT',
  'MODEL_REQUEST_OUTCOME_UNKNOWN',
  MODEL_PROVIDER_STOP_REASON_ERROR_CODE,
])

const MODEL_EVENT_CONTEXT_FIELDS = Object.freeze([
  'userId',
  'sessionId',
  'jobId',
  'stepId',
  'iteration',
  'phase',
  'executed',
])

function modelEventContext(context, attempt) {
  const source = context && typeof context === 'object' ? context : {}
  const metadata = {}
  for (const field of MODEL_EVENT_CONTEXT_FIELDS) {
    const value = source[field]
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      metadata[field] = value
    }
  }
  metadata.attempt = attempt
  return Object.freeze(metadata)
}

async function prepareRequest(loopEvents, request, context, attempt) {
  const initial = assertRequest(request)
  if (!loopEvents || typeof loopEvents.waterfall !== 'function') return initial
  const prepared = await loopEvents.waterfall('request', initial, modelEventContext(context, attempt))
  return assertRequest(prepared)
}

async function prepareInvocation({ request, attempt, loopEvents, context, beforeRequest }) {
  const prepared = await prepareRequest(loopEvents, request, context, attempt)
  if (typeof beforeRequest === 'function') {
    const replacement = await beforeRequest({ request: prepared, attempt, kind: 'model' })
    if (replacement !== undefined) return assertRequest(replacement)
  }
  return prepared
}

/**
 * Execute one physical model request. The request event is a waterfall, and a
 * request-error listener may claim exactly one retry with { kind: 'retry' }.
 */
export async function runModelStep({
  request,
  runModel,
  beforeRequest = null,
  loopEvents = null,
  context = {},
} = {}) {
  if (typeof runModel !== 'function') throw new TypeError('runModel must be a function')

  let attemptedRequest = request
  let preparedRequest
  try {
    preparedRequest = await prepareInvocation({
      request: attemptedRequest,
      attempt: 1,
      loopEvents,
      context,
      beforeRequest,
    })
    return await runModel(preparedRequest)
  } catch (error) {
    if (error?.unsafeToReplay === true || NON_REPLAYABLE_MODEL_ERROR_CODES.has(error?.code)) throw error
    if (!loopEvents || typeof loopEvents.waterfall !== 'function') throw error
    const failedRequest = preparedRequest ?? attemptedRequest
    const decision = await loopEvents.waterfall('request-error', {
      kind: 'error',
      error,
      request: failedRequest,
      attempt: 1,
    }, modelEventContext(context, 1))
    if (decision?.kind !== 'retry') throw error
    attemptedRequest = decision.request ?? failedRequest
  }

  const retriedRequest = await prepareInvocation({
    request: attemptedRequest,
    attempt: 2,
    loopEvents,
    context,
    beforeRequest,
  })
  return runModel(retriedRequest)
}

export function grossEvaluation(env = process.env) {
  return env.GUGO_LIVE_EVAL === '1' && env.GUGO_EVAL_METER === 'gross'
}

function exhausted() {
  throw Object.assign(new Error('Insufficient evaluation budget for another model request'), {
    code: 'MODEL_BUDGET_EXCEEDED', retryable: false, modelRequestOutcome: 'not_sent',
  })
}

// Bound the wire output before fingerprinting. Input is an estimate; the
// runtime still reconciles actual usage on receipt. Never resize a replay.
export function fitEvaluationRequest(state, request, env = process.env) {
  if (!grossEvaluation(env)) return request
  const prior = state.restoredModelInvocation
  if (prior && prior.status !== 'failed') return prior.evalOutputCap
    ? { ...request, maxTokens: prior.evalOutputCap } : request
  const budget = state.budget?.snapshot?.()
  if (!budget || (budget.maxModelCalls > 0 && budget.modelCalls >= budget.maxModelCalls)) exhausted()
  if (!(budget.maxModelTokens > 0)) return request
  const input = estimateContextTokens(request.messages, request.tools)
  const remaining = budget.maxModelTokens - budget.modelTokens - Math.ceil(input * 1.1) - 256
  if (!Number.isSafeInteger(remaining) || remaining < 256) exhausted()
  // Keep a stable wire configuration until the remaining envelope actually
  // binds. Changing max_tokens on every request defeats route attribution.
  const explicit = Number(request.maxTokens ?? request.max_tokens)
  const ceiling = Math.min(32768, remaining)
  return { ...request, maxTokens: explicit > 0 ? Math.min(ceiling, explicit) : ceiling }
}

// Request-shaping helpers for the steering/model-request phase.
// Extracted from runtime-initializeSteering.js; each helper stays pure and
// returns a new request so callers keep the original wire fingerprint intact.

export function applyTimeoutRecoveryHintToRequest(s, request, fingerprint, resolution, previousDiagnostics) {
  const recoveredFromTimeout = resolution.kind === 'retry'
    && previousDiagnostics
    && (
      previousDiagnostics.upstreamCode === 'MODEL_TIMEOUT'
      || ['idle', 'first_token'].includes(String(previousDiagnostics.timeoutPhase || '').toLowerCase())
    )
  if (!recoveredFromTimeout || !Array.isArray(request.messages)) {
    return { request, fingerprint }
  }
  const hasRecoveryHint = request.messages.some((message) => (
    message?.role === 'system'
    && typeof message.content === 'string'
    && message.content.trim().startsWith(MODEL_STREAM_TIMEOUT_RECOVERY_MARKER)
  ))
  if (hasRecoveryHint) return { request, fingerprint }
  const nextRequest = {
    ...request,
    messages: [
      ...request.messages,
      { role: 'system', content: buildStreamTimeoutRecoveryGuidance(previousDiagnostics) },
    ],
  }
  const nextFingerprint = fingerprintModelRequest(nextRequest, {
    jobId: s.job?.id,
    stepId: s.step?.id,
    iteration: s.iter,
    modelName: s.job?.modelName,
    modelProviderId: s.job?.modelProviderId,
    modelConfigRevision: s.job?.modelConfigRevision,
    attachmentIds: Array.isArray(s.job?.managedAttachments)
      ? s.job.managedAttachments.map((attachment) => attachment?.id)
      : [],
  })
  return { request: nextRequest, fingerprint: nextFingerprint }
}

export function budgetRetryRequest(modelRequest, retry) {
  if (!retry) return modelRequest
  const tool = modelRequest.tools?.length === 1 ? modelRequest.tools[0].function : null
  const draftKey = tool?.name === 'draft_text' && tool.parameters?.properties?.key?.enum?.[0]
  const text = tool?.parameters?.properties?.text
  if (draftKey && retry.compactDraft && Number.isSafeInteger(text?.maxLength)) {
    // Reduce only the proposed fragment. Reasoning and tool arguments share
    // the provider budget, which is calculated separately at dispatch.
    const maxLength = Math.ceil(text.maxLength * (retry.attempt === 1 ? 0.7 : 0.5))
    const fragment = { ...tool, parameters: { ...tool.parameters, properties: {
      ...tool.parameters.properties, text: { ...text, maxLength },
    } } }
    const focus = 'Keep the same section boundary. Follow the tool description and simplify optional details.'
    const content = 'Call draft_text now for ' + JSON.stringify(draftKey) + ' in at most ' + maxLength + ' characters. ' + focus
    return { ...modelRequest, budgetRetry: retry, tools: [{ ...modelRequest.tools[0], function: fragment }],
      messages: [...modelRequest.messages, { role: 'system', content }] }
  }
  const instruction = draftKey
    ? 'Return one draft_text call now for ' + JSON.stringify(draftKey) + '. ' + tool.description
    : 'Produce the next required output directly. Follow the original instructions and use only allowed tools.'
  const scope = retry.attempt === 1
    ? 'The previous response hit the output limit. Choose one solution and omit alternatives.'
    : 'Use the shortest complete version that meets this step. Do not repeat earlier work or simulate future steps.'
  return { ...modelRequest, budgetRetry: retry,
    messages: [...modelRequest.messages, { role: 'system', content: scope + ' ' + instruction }] }
}

export function prepareWorkRequest(s, context, preparedRequest) {
  if (context.actionProfile && !context.consumeSummaryBudget && preparedRequest.requestPurpose !== 'context_summary') {
    preparedRequest = { ...preparedRequest, actionProfile:context.actionProfile }
  }
  let messages = !context.consumeSummaryBudget && s.job?.origin === 'chat' && s.mutationExecutionObserved
    && s.taskWork?.progressMark?.() > 0
    ? projectPriorDiscovery(preparedRequest.messages) : preparedRequest.messages
  if (!context.consumeSummaryBudget && context.actionProfile?.fixedEffort === 'max'
    && preparedRequest.tools?.length === 1 && preparedRequest.tools[0].function?.name === 'draft_text') {
    messages = projectRepeatedDraftHistory(messages)
  }
  if (messages !== preparedRequest.messages) preparedRequest = {...preparedRequest, messages}
  if (!context.consumeSummaryBudget && preparedRequest.requestPurpose !== 'context_summary') {
    const pinned = s.taskWork?.acceptance?.prompt()
    if (pinned) preparedRequest = { ...preparedRequest, messages: [...preparedRequest.messages, { role: 'system', content: pinned }] }
  }
  // Price the pinned acceptance evidence as part of the actual wire request.
  return fitEvaluationRequest(s, preparedRequest)
}
