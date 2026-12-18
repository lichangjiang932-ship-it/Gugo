import { createHash } from 'node:crypto'

// These are pacing signals, not verification of the task. Count a bounded
// number of distinct host receipts; never infer progress from a plan, model
// text, call ID, elapsed time, directory listing or repeated window.
const MAX_MARKS = 64
const hashPattern = /^[a-f0-9]{64}$/u

export function restoreMilestones(raw) {
  const ids = raw?.ids
  if (!Array.isArray(ids) || ids.length > MAX_MARKS || !ids.every(id => typeof id === 'string' && hashPattern.test(id))
    || new Set(ids).size !== ids.length || !Number.isSafeInteger(raw.iteration) || raw.iteration < 0) return {ids:[],iteration:-1}
  return {ids:[...ids],iteration:raw.iteration}
}

function proof(name, result, epoch) {
  const target = result.absolutePath || result.path
  if (['write_file','edit_file'].includes(name) && target && result.changed !== false && hashPattern.test(result.sha256)) {
    return ['version',target,result.sha256]
  }
  if (name === 'inspect_visual_artifact' && target && result.renderer && result.bytes > 0
    && (result.image?.captured === true || result.image?.data)) {
    // A screenshot of an animation can change bytes on every call. Only
    // count the same target/page once between actual workspace changes.
    return ['render',target,result.page || 1,epoch]
  }
  if (name.startsWith('create_') && result.artifactId && result.filename && !result.formatValidationPolicyBlocked) {
    return ['artifact',result.artifactId]
  }
  if (name === 'run_project_check' && result.exitCode === 0 && !result.timedOut && result.cwd) {
    return ['project', result.cwd, result.check || result.script || result.kind || '', epoch]
  }
  return null
}

export function recordMilestone(marks,call,result,observation,epoch,savedDraft = false) {
  if (!observation?.executed || !Number.isSafeInteger(observation.iteration) || observation.iteration < 0
    || call.dynamicToolRegistrationId || typeof call.name !== 'string' || marks.ids.length >= MAX_MARKS
    || result?.ok !== true || result.executed === false || result.dryRun || result.dry_run || result.denied
    || result.cancelled || result.interrupted || result.requiresUserVerification || result.truncated || result._truncated) return
  // The ledger checked the turn owner and digest. Re-keying identical bytes
  // does not create new work. This never counts as a write or publication.
  const key = savedDraft && call.name === 'draft_text' && call.args.text.trim()
    ? ['draft', call.args.text] : proof(call.name,result,epoch)
  if (!key) return
  const id = createHash('sha256').update(JSON.stringify(key)).digest('hex')
  if (marks.ids.includes(id)) return
  marks.ids.push(id)
  marks.iteration = observation.iteration
}

export function hasNewMilestone(s, plan) {
  if (plan?.tool !== 'checkpoint_progress' || plan.cycle?.mode !== 'observe' || !plan.cycle.active
    || plan.cycle.lastCall || s.appliedSteeringIds?.size || s.mutationSteeringPending) return false
  const previous = s.executionShortStepContinuation
  const latest = s.taskWork?.milestoneIteration?.()
  if (!Number.isSafeInteger(latest) || latest < 0 || latest !== s.iter-1) return false
  if (!previous) return !s.reasoningRunawayRetries
  return !previous.repetition && Number.isSafeInteger(previous.progressMark)
    && previous.iteration < s.iter && s.taskWork.progressMark() > previous.progressMark
}

export function remainingStepContext(state) {
  const usage = state.modelContextUsage
  const occupied = Math.max(usage?.inputTokens || 0, usage?.retainedEstimatedTokens || 0)
  return state.contextWindow > 0 && occupied > 0 ? state.contextWindow - occupied : undefined
}

// Only one extra continuation per turn, after a later, newly evidenced
// milestone. The caller still requires a certified pre-output cancellation,
// a settled invocation, a durable checkpoint and an empty tool queue.
export function allowProgressContinuation(s, plan, error, env = process.env) {
  const previous = s.executionShortStepContinuation
  if (s.reasoningRunawayRetries !== 1 || !previous || previous.tool !== 'checkpoint_progress'
    || error.reasoningLoopDetected || error.reasoningHardLimit || error.unsafeToReplay
    || String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim() || !hasNewMilestone(s,plan)) return false
  const b = s.budget?.snapshot?.()
  if (!b || (b.maxModelCalls > 0 && b.modelCalls + 2 > b.maxModelCalls)
    || (b.maxTotalCalls > 0 && b.used >= b.maxTotalCalls)
    || (b.maxWallMs > 0 && b.elapsed >= b.maxWallMs)) return false
  const space = remainingStepContext(s)
  if ((space !== undefined && space < 8192) || !(s.contextWindow >= 16384)) return false
  const input = space === undefined ? s.contextWindow : s.contextWindow - space
  return !(b.maxModelTokens > 0) || b.maxModelTokens - b.modelTokens >= input + 8192
}
