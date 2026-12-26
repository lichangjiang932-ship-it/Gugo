import { randomUUID } from 'node:crypto'
import { deliveryAcceptanceHint, memberOutcome, summarizeBatch } from '../../shared/subagentOutcome.js'
import { createJobBudget } from '../utils/jobBudget.js'
import { requestApproval } from './approvalGate.js'
import {
  normalizePromptContextIds,
} from './optionalPromptContext.js'
import { prepareInlineSkillsForPrompt } from './promptCompiler.js'
import {
  createSubagentApprovalContext,
} from './subagentApprovalContext.js'
import { SUBAGENT_MAX_PER_BATCH } from './subagentBatchConfig.js'
import { resolveSubagentModelBinding } from './subagentModelBindingRuntime.js'
import { invokeRuntimeSubagentProvider } from './subagentProvider.js'
import {
  MAX_SUBAGENT_DEPTH,
  SUBAGENT_BUDGET,
  SUBAGENT_NEEDS_VERIFICATION,
  SUBAGENT_SIDE_EFFECT_RECOVERY_KIND,
  SUBAGENT_TYPES,
} from './subagentRuntimePolicy.js'
import { boundedRecoveryId } from './subagentRunState.js'
import { subagentTaskType } from '../utils/subagentTaskPolicy.js'
import { worktreeDisposition } from '../utils/toolCallResults.js'
import { bindRoleModels } from './subagentRoleModels.js'
import { appendDeliveryObservation, buildDeliveryHandoff, withDeliveryHandoff } from './subagentDeliveryHandoff.js'
import { bindDependencies, splitSubagentWork, withFindings } from './subagentCoordination.js'
import { normalizeSubagentIsolation, normalizeSubagentMaxTurns } from './subagentWorktreeIsolation.js'

let runSubagentImpl = null

export function configureSubagentBatchRunner(runSubagent) {
  if (typeof runSubagent !== 'function') {
    throw new TypeError('subagent batch runner must be a function')
  }
  runSubagentImpl = runSubagent
}

function normalizeSubagentTasks(request = {}) {
  const rawTasks = splitSubagentWork(request)
  if (rawTasks.length > SUBAGENT_MAX_PER_BATCH) {
    throw new Error(`a subagent batch may contain at most ${SUBAGENT_MAX_PER_BATCH} tasks`)
  }
  const tasks = rawTasks.map((task, index) => {
    const type = subagentTaskType(task)
    const prompt = String(task?.prompt || '').trim()
    const description = String(task?.description || `subtask ${index + 1}`).trim().slice(0, 120)
    if (!SUBAGENT_TYPES[type]) throw new Error(`unknown subagent type: ${type}`)
    if (!prompt) throw new Error(`subagent task ${index + 1} requires prompt`)
    if (prompt.length > 20_000) throw new Error(`subagent task ${index + 1} prompt exceeds 20000 characters`)
    const role = String(task?.role || description).trim().slice(0, 120)
    const agentId = String(task?.agentId || task?.agent_id || request?.agentId || request?.agent_id || '').trim() || null
    const skillIds = normalizePromptContextIds(task?.skillIds || task?.skill_ids || request?.skillIds || request?.skill_ids)
    const skillDefinitions = prepareInlineSkillsForPrompt({
      skillIds,
      skillDefinitions: request?.skillDefinitions,
    })
    const modelName = String(task?.modelName || task?.model_name || request?.modelName || request?.model_name || '').trim() || undefined
    const modelProviderId = String(
      task?.modelProviderId || task?.model_provider_id
      || request?.modelProviderId || request?.model_provider_id || '',
    ).trim() || null
    const rawConfigRevision = task?.modelConfigRevision ?? task?.model_config_revision
      ?? request?.modelConfigRevision ?? request?.model_config_revision
    const modelConfigRevision = Number(rawConfigRevision)
    const maxTurns = normalizeSubagentMaxTurns(
      task?.max_turns ?? task?.maxTurns ?? request?.max_turns ?? request?.maxTurns,
    )
    const isolation = normalizeSubagentIsolation(task?.isolation ?? request?.isolation ?? 'inherit')
    return {
      type, prompt, description, role, agentId, skillIds, skillDefinitions, modelName,
      modelProviderId,
      modelConfigRevision: Number.isInteger(modelConfigRevision) && modelConfigRevision > 0
        ? modelConfigRevision
        : null,
      maxTurns,
      isolation,
      ...(request.workflow === 'delivery_cycle' ? {
        deliveryStage: task.deliveryStage, deliveryGoal: task.deliveryGoal, deliveryRequirements: task.deliveryRequirements,
        deliveryContext: task.deliveryContext,
      } : {}),
    }
  })
  return bindDependencies(rawTasks, tasks)
}

const MAX_RECORDED_SUBAGENT_STEPS = 24

function extractSubagentStepTarget(args) {
  if (!args || typeof args !== 'object') return ''
  const raw = args.path || args.filePath || args.file || args.command || args.query || args.url || args.pattern || ''
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 100)
}

function emitSubagentProgress(onProgress, event) {
  if (typeof onProgress !== 'function') return
  try {
    onProgress(event)
  } catch {
    /* live subagent progress is best-effort */
  }
}

function progressToolId(value) {
  if (typeof value === 'string') return value.trim() ? value : ''
  return Number.isSafeInteger(value) ? String(value) : ''
}

function pendingProgressStep(steps, toolCallId, name, allowLegacyMatch = true) {
  if (toolCallId) return steps.find(step => step.toolCallId === toolCallId && step.status === 'running')
  if (!name || !allowLegacyMatch) return undefined
  const active = steps.filter(step => step.name === name && step.status === 'running')
  return active.length === 1 ? active[0] : undefined
}

function createMemberProgressHandler({ index, task, total, onProgress, steps }) {
  let unrecordedStarts = false
  return (event) => {
    if (!event || typeof event !== 'object') return
    const at = Date.now()
    if (event.type === 'model_request') {
      emitSubagentProgress(onProgress, {
        kind: 'model_request',
        index,
        total,
        iteration: Number(event.iteration) || 0,
        at,
      })
      return
    }
    if (event.type === 'tool_start') {
      const name = String(event.name || '').trim()
      const target = extractSubagentStepTarget(event.args)
      const toolCallId = progressToolId(event.toolCallId)
      if (name && (!toolCallId || !steps.some(step => step.toolCallId === toolCallId))) {
        if (steps.length < MAX_RECORDED_SUBAGENT_STEPS) {
          steps.push({ toolCallId, name, target, status: 'running', ok: null })
        } else {
          unrecordedStarts = true
        }
      }
      emitSubagentProgress(onProgress, {
        kind: 'tool_start',
        index,
        total,
        type: task.type,
        toolCallId,
        name,
        target,
        at,
      })
      return
    }
    if (event.type === 'tool_result') {
      if (typeof event.ok !== 'boolean') return
      const toolCallId = progressToolId(event.toolCallId)
      const name = String(event.name || '').trim()
      const ok = event.ok
      const matched = pendingProgressStep(steps, toolCallId, name, !unrecordedStarts)
      if (matched) {
        matched.status = ok ? 'success' : 'error'
        matched.ok = ok
      }
      emitSubagentProgress(onProgress, {
        kind: 'tool_result',
        index,
        total,
        toolCallId,
        name,
        ok,
        at,
      })
    }
  }
}

function failedMember(error, isolation) {
  const cause = error?.code === 'SUBAGENT_TERMINAL_PERSISTENCE_FAILED' ? error.cause : error
  const worktree = isolation === 'worktree'
    ? worktreeDisposition(cause?.worktree) || worktreeDisposition(error?.worktree) : null
  const recoveryNotice = worktree ? { worktree } : {}
  if (cause?.requiresUserVerification === true) {
    const recovery = cause.recoveryKind === SUBAGENT_SIDE_EFFECT_RECOVERY_KIND
    return {
      status: SUBAGENT_NEEDS_VERIFICATION,
      requiresUserVerification: true,
      ...(recovery ? {
        id: boundedRecoveryId(cause.runId), runId: boundedRecoveryId(cause.runId),
        toolCallId: boundedRecoveryId(cause.toolCallId), recoveryKind: SUBAGENT_SIDE_EFFECT_RECOVERY_KIND,
      } : {}),
      error: 'Subagent side-effect outcome requires manual verification before explicit resume.',
      ...recoveryNotice,
    }
  }
  return { status: error?.name === 'AbortError' ? 'interrupted' : 'failed', error: error?.message || String(error), ...recoveryNotice }
}

function batchVerdict(batchOutcome, cancelled, deniedByUser) {
  if (batchOutcome?.needsVerification) {
    return {
      ok: false, retryable: false, requiresUserVerification: true, code: 'SIDE_EFFECT_OUTCOME_UNKNOWN',
      error: 'Verify the affected subagent operation before continuing. Do not repeat the batch.',
    }
  }
  if (cancelled) return { ok: false, cancelled: true, retryable: false, code: 'turn_cancelled', error: 'Subagent batch cancelled.' }
  if (deniedByUser) {
    return {
      ok: false, deniedByUser: true, code: 'approval_denied', retryable: false,
      error: 'The user declined a subagent operation. Unstarted tasks were skipped.',
    }
  }
  if (batchOutcome && batchOutcome.completed === batchOutcome.total) return { ok: true }
  return {
    ok: false, code: 'subagent_batch_incomplete', retryable: false,
    error: 'Not every delegated task completed. Inspect individual run states and retain completed work.',
    hint: 'Address the unfinished scope only. Do not replay completed operations or treat member reports as verification.',
  }
}

// An agent's report can inform the parent, but cannot approve an artifact or
// grant new permissions. Until the host has an independent check bound to the
// output, completion of all three stages is only operational success.
function deliveryAcceptanceFor(execution) {
  if (execution.requiresUserVerification) {
    return { version: 1, status: 'blocked', reason: 'side_effect_outcome_unknown' }
  }
  if (execution.cancelled) return { version: 1, status: 'blocked', reason: 'cancelled' }
  if (!execution.ok) return { version: 1, status: 'blocked', reason: 'stage_incomplete' }
  return { version: 1, status: 'pending_review', reason: 'verified_receipt_missing' }
}

async function executeBatchMember({ task, index, total, team, shared, onProgress, skipped, blockedBy, captureHandoff }) {
  const steps = []
  const observations = []
  let observationsTruncated = false
  const onMemberProgress = createMemberProgressHandler({ index, task, total, onProgress, steps })
  const linkInfo = {
    ...(task.assignedModel ? { assignedModel: task.assignedModel } : {}),
    ...(task.dependsOn.length ? { dependsOn: task.dependsOn } : {}),
    ...(task.mergeFindings ? { synthesis: true } : {}),
    ...(blockedBy.length ? { blockedBy } : {}),
  }
  const startedAt = Date.now()
  let outcome = { status: 'skipped' }
  if (!skipped) {
    emitSubagentProgress(onProgress, {
      kind: 'member_start', index, total, type: task.type, role: task.role, description: task.description, at: startedAt, ...linkInfo,
    })
    try {
      const value = await runSubagentImpl({
        ...shared,
        ...task,
        team: { ...team, role: task.role, memberIndex: index },
        captureDeliveryHandoff: Boolean(task.deliveryStage),
        onProgress: event => {
          onMemberProgress(event)
          if (task.deliveryStage && event?.type === 'tool_result') {
            if (appendDeliveryObservation(observations, event.deliveryObservation)) observationsTruncated = true
          }
        },
      })
      const status = memberOutcome(value)
      outcome = status === SUBAGENT_NEEDS_VERIFICATION
        ? failedMember({ ...value, runId: value?.runId || value?.id, requiresUserVerification: true }, task.isolation)
        : {
            status, id: value?.id, result: value?.resultText,
            ...(value?.deniedByUser === true ? { deniedByUser: true } : {}),
            ...(value?.worktree ? { worktree: value.worktree } : {}),
          }
    } catch (error) {
      outcome = failedMember(error, task.isolation)
    }
  }
  const durationMs = skipped ? 0 : Math.max(0, Date.now() - startedAt)
  const ok = outcome.status === 'completed'
  emitSubagentProgress(onProgress, {
    kind: 'member_done', index, total, status: outcome.status, ok, durationMs, stepCount: steps.length, at: Date.now(), ...linkInfo,
  })
  const run = { ...outcome, ...linkInfo, ok, type: task.type, description: task.description, steps, durationMs }
  if (ok && task.deliveryStage) captureHandoff?.(buildDeliveryHandoff(task, run, observations, observationsTruncated))
  return run
}

export async function runSubagentBatch({
  userId,
  request,
  locale = 'zh',
  depth = 0,
  parentSessionId = null,
  parentMessageId = null,
  signal,
  budget = null,
  approvalContext = null,
  approveTool = requestApproval,
  callModel = undefined,
  executeTool = undefined,
  preparePromptContext,
  runToolLoop = undefined,
  sideEffectLedger = null,
  persistencePort = null,
  resolveModelBinding = resolveSubagentModelBinding,
  invokeSubagentProvider = invokeRuntimeSubagentProvider,
  onProgress = null,
} = {}) {
  if (!userId) throw new Error('userId is required')
  if (depth >= MAX_SUBAGENT_DEPTH) {
    return {
      ok: false,
      code: 'subagent_depth_exceeded',
      error: `general subagents may nest at most ${MAX_SUBAGENT_DEPTH} levels`,
      retryable: false,
    }
  }
  const normalized = normalizeSubagentTasks(request)
  const tasks = request?.workflow === 'delivery_cycle'
    ? bindRoleModels(normalized, { userId, resolveModelBinding }) : normalized
  const team = {
    id: String(request?.team_id || `team-${randomUUID()}`),
    name: String(request?.team_name || (tasks.length > 1 ? 'Subagent swarm' : 'Subagent run')).slice(0, 120),
    mode: tasks.length > 1 ? 'swarm' : 'solo',
    size: tasks.length,
  }
  const shared = {
    userId,
    locale,
    parentSessionId,
    parentMessageId,
    depth: depth + 1,
    signal,
    budget: budget || createJobBudget({ ...SUBAGENT_BUDGET }),
    approvalContext: approvalContext || createSubagentApprovalContext(),
    approveTool,
    callModel,
    executeTool,
    preparePromptContext,
    runToolLoop,
    sideEffectLedger,
    persistencePort,
    resolveModelBinding,
    invokeSubagentProvider,
  }
  const parallel = tasks.length > 1 && request?.workflow !== 'delivery_cycle'
  const reportProgress = typeof onProgress === 'function' ? event => onProgress({ ...event, parallel }) : null
  let verificationBlocked = false
  let deniedByUser = false
  // Read-only subagents (explore/plan) and worktree-isolated subagents run in
  // parallel safely. Multiple mutating `general` subagents sharing the parent
  // workspace are serialized to prevent concurrent file write corruption.
  let sharedWriterQueue = Promise.resolve()
  const scheduled = []
  const deliveryHandoffs = new Map()
  const runMember = (task, index) => {
    const start = async () => {
      const inputs = task.dependsOn.length ? await Promise.all(task.dependsOn.map(n => scheduled[n - 1])) : []
      const blockedBy = task.dependsOn.filter((_, i) => !inputs[i].ok
        || (task.mergeFindings && (typeof inputs[i].result !== 'string' || !inputs[i].result.trim())))
      const skipped = blockedBy.length > 0 || verificationBlocked || deniedByUser || signal?.aborted === true
      const readyTask = skipped ? task : withFindings(task, inputs)
      const projectedTask = skipped || !task.deliveryStage ? readyTask
        : withDeliveryHandoff(readyTask, [...deliveryHandoffs.values()])
      const run = await executeBatchMember({
        task: projectedTask, index, total: tasks.length, team, shared, onProgress: reportProgress,
        skipped, blockedBy, captureHandoff: handoff => { if (handoff) deliveryHandoffs.set(index, handoff) },
      })
      if (run.requiresUserVerification) verificationBlocked = true
      if (run.deniedByUser) deniedByUser = true
      return run
    }
    if (task.type === 'general' && task.isolation !== 'worktree') {
      const next = sharedWriterQueue.then(start, start)
      sharedWriterQueue = next.catch(() => {})
      return next
    }
    return start()
  }
  // Dependencies only point backwards, so enqueueing a writer behind the
  // shared writer queue can never wait on its own successor.
  tasks.forEach((task, index) => scheduled.push(runMember(task, index)))
  const runs = await Promise.all(scheduled)
  const batchOutcome = summarizeBatch(runs)
  const execution = batchVerdict(batchOutcome, signal?.aborted === true, deniedByUser)
  const acceptance = request?.workflow === 'delivery_cycle' ? deliveryAcceptanceFor(execution) : null
  return {
    ...execution,
    batchOutcome,
    ...(acceptance ? { deliveryAcceptance: acceptance, deliveryAcceptanceHint: deliveryAcceptanceHint(acceptance) } : {}),
    ...(tasks.some(task => task.mergeFindings) ? {
      synthesisMembers: runs.flatMap((run, i) => run.synthesis && run.ok ? [i + 1] : []),
    } : {}),
    parallel,
    team: {
      ...team,
      members: runs.map((run, index) => ({
        runId: run.id || null,
        role: tasks[index].role,
        type: tasks[index].type,
        status: run.status,
        transcriptRef: run.id ? `subagent:${run.id}` : null,
      })),
    },
    runs,
  }
}

export { normalizeSubagentTasks }
