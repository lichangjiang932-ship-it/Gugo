import { estimateContextTokens } from '../contextCompactionMetrics.js'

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
