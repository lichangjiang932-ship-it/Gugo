import { hasNewMilestone, remainingStepContext } from './workMilestones.js'
import { requestReasoningWindow } from './executionShortStep.js'

// Character windows are soft, pre-action controls. They never reset the
// per-turn continuation fence or substitute for provider token accounting.
export function adaptiveStepWindow(plan, reservation, sample = {}, env = process.env) {
  const base = requestReasoningWindow(plan, reservation, env)
  if (String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()) return base
  const { contextWindow, remainingContext, maxModelTokens, modelTokens, modelCalls, maxModelCalls, toolResults } = sample
  const lastCall = maxModelCalls > 0 && modelCalls + 1 >= maxModelCalls
  let chars = base
  // Synthesis after a new output/check is not a discovery action. The same
  // context, model budget, operator cutoff and hard guard still win below.
  if (!lastCall && !reservation?.repetition && sample.milestone && plan.cycle?.mode === 'observe' && !plan.cycle.pagePart) {
    chars = Math.max(chars, reservation ? 48000 : 32000)
  }
  if (plan.tool === 'read_file') chars = Math.min(chars, 8000)
  if (!reservation && !lastCall && plan.groundedEdit && !plan.partialRead
      && contextWindow >= 32768 && remainingContext >= 16384 && toolResults > 0) {
    // A real versioned read is progress. Avoid discarding productive work at
    // exactly the same cutoff used when the model was just locating a file.
    chars = Math.max(chars, 32000)
  }
  if (lastCall || reservation?.repetition) chars = Math.min(chars, plan.chars)
  const remaining = maxModelTokens > 0 && Number.isFinite(modelTokens) ? maxModelTokens - modelTokens : Infinity
  const space = Math.min(remaining, Number.isFinite(remainingContext) ? remainingContext : Infinity)
  if (Number.isFinite(space)) {
    // Reserve part of the available window for tool arguments and output.
    chars = Math.min(chars, Math.max(2048, Math.floor(space * 1.5)))
  }
  const hard = Number(env.MODEL_EXECUTION_REASONING_MAX_CHARS ?? env.MODEL_REASONING_MAX_CHARS)
  if (Number.isSafeInteger(hard) && hard > 0) {
    if (hard <= plan.chars) return plan.chars // the hard guard retains priority
    chars = Math.min(chars, hard - 1)
  }
  return chars
}

export function turnReasoningWindow(state, plan, reservation) {
  const budget = state.budget?.snapshot?.() || {}
  const milestone = hasNewMilestone(state, plan)
    || (reservation?.iteration === state.iter && reservation?.afterMilestone === true)
  return adaptiveStepWindow(plan, reservation, {
    ...budget, contextWindow: state.contextWindow, toolResults: budget.used,
    milestone, remainingContext: remainingStepContext(state),
  })
}
