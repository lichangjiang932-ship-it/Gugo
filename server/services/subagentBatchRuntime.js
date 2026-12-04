import { randomUUID } from 'node:crypto'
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
import { subagentTasks, subagentTaskType } from '../utils/subagentTaskPolicy.js'
import { normalizeSubagentIsolation, normalizeSubagentMaxTurns } from './subagentWorktreeIsolation.js'

let runSubagentImpl = null

export function configureSubagentBatchRunner(runSubagent) {
  if (typeof runSubagent !== 'function') {
    throw new TypeError('subagent batch runner must be a function')
  }
  runSubagentImpl = runSubagent
}

function normalizeSubagentTasks(request = {}) {
  const rawTasks = subagentTasks(request)
  if (rawTasks.length > SUBAGENT_MAX_PER_BATCH) {
    throw new Error(`a subagent batch may contain at most ${SUBAGENT_MAX_PER_BATCH} tasks`)
  }
  return rawTasks.map((task, index) => {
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
    }
  })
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

function createMemberProgressHandler({ index, task, total, onProgress, steps }) {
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
      const toolCallId = String(event.toolCallId || `step-${steps.length + 1}`)
      if (name && steps.length < MAX_RECORDED_SUBAGENT_STEPS) {
        steps.push({ toolCallId, name, target, status: 'running', ok: null })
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
      const toolCallId = String(event.toolCallId || '')
      const ok = event.ok !== false
      const matched = [...steps].reverse().find((step) => (
        (toolCallId && step.toolCallId === toolCallId)
        || (step.name === event.name && step.status === 'running')
      ))
      if (matched) {
        matched.status = ok ? 'success' : 'error'
        matched.ok = ok
      }
      emitSubagentProgress(onProgress, {
        kind: 'tool_result',
        index,
        total,
        toolCallId,
        name: String(event.name || '').trim(),
        ok,
        at,
      })
    }
  }
}

function formatSettledSubagentRun(result, task, { durationMs, steps }) {
  if (result.status === 'fulfilled') {
    return {
      ok: result.value.status === 'completed',
      id: result.value.id,
      type: task.type,
      description: task.description,
      status: result.value.status,
      durationMs,
      steps,
      result: result.value.resultText,
      ...(result.value.worktree ? { worktree: result.value.worktree } : {}),
    }
  }
  const recovery = result.reason?.recoveryKind === SUBAGENT_SIDE_EFFECT_RECOVERY_KIND
    && result.reason?.requiresUserVerification === true
    ? {
        runId: boundedRecoveryId(result.reason.runId),
        toolCallId: boundedRecoveryId(result.reason.toolCallId),
        requiresUserVerification: true,
        recoveryKind: SUBAGENT_SIDE_EFFECT_RECOVERY_KIND,
      }
    : null
  return {
    ok: false,
    ...(recovery?.runId ? { id: recovery.runId } : {}),
    type: task.type,
    description: task.description,
    status: recovery ? SUBAGENT_NEEDS_VERIFICATION : 'failed',
    durationMs,
    steps,
    error: recovery
      ? 'Subagent side-effect outcome requires manual verification before explicit resume.'
      : result.reason?.message || String(result.reason),
    ...(recovery || {}),
  }
}

function executeBatchMember({
  task, index, total, team, shared, steps, onDuration, onProgress,
}) {
  const startedAt = Date.now()
  emitSubagentProgress(onProgress, {
    kind: 'member_start',
    index,
    total,
    type: task.type,
    role: task.role,
    description: task.description,
    at: startedAt,
  })
  const handleProgress = createMemberProgressHandler({ index, task, total, onProgress, steps })
  return Promise.resolve().then(() => runSubagentImpl({
    ...shared,
    type: task.type,
    prompt: task.prompt,
    description: task.description,
    agentId: task.agentId,
    skillIds: task.skillIds,
    skillDefinitions: task.skillDefinitions,
    modelName: task.modelName,
    modelProviderId: task.modelProviderId,
    modelConfigRevision: task.modelConfigRevision,
    maxTurns: task.maxTurns,
    isolation: task.isolation,
    team: { ...team, role: task.role, memberIndex: index },
    onProgress: handleProgress,
  })).then((value) => {
    const durationMs = Math.max(0, Date.now() - startedAt)
    onDuration(durationMs)
    emitSubagentProgress(onProgress, {
      kind: 'member_done',
      index,
      total,
      status: value?.status || 'completed',
      ok: value?.status === 'completed',
      durationMs,
      stepCount: steps.length,
      at: Date.now(),
    })
    return value
  }, (error) => {
    const durationMs = Math.max(0, Date.now() - startedAt)
    onDuration(durationMs)
    emitSubagentProgress(onProgress, {
      kind: 'member_done',
      index,
      total,
      status: error?.name === 'AbortError' ? 'interrupted' : 'failed',
      ok: false,
      durationMs,
      stepCount: steps.length,
      at: Date.now(),
    })
    throw error
  })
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
  const tasks = normalizeSubagentTasks(request)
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
  const memberSteps = tasks.map(() => [])
  const memberDurations = tasks.map(() => 0)
  // Read-only subagents (explore/plan) and worktree-isolated subagents run in
  // parallel safely. Multiple mutating `general` subagents sharing the parent
  // workspace are serialized to prevent concurrent file write corruption.
  let sharedWriterQueue = Promise.resolve()
  const runMember = (task, index) => {
    const start = () => executeBatchMember({
      task,
      index,
      total: tasks.length,
      team,
      shared,
      steps: memberSteps[index],
      onDuration: (durationMs) => { memberDurations[index] = durationMs },
      onProgress,
    })
    if (task.type === 'general' && task.isolation !== 'worktree') {
      const next = sharedWriterQueue.then(start, start)
      sharedWriterQueue = next.catch(() => {})
      return next
    }
    return start()
  }
  const settled = await Promise.allSettled(tasks.map((task, index) => runMember(task, index)))
  const runs = settled.map((result, index) => formatSettledSubagentRun(result, tasks[index], {
    durationMs: memberDurations[index],
    steps: memberSteps[index],
  }))
  return {
    ok: runs.some((run) => run.ok),
    parallel: tasks.length > 1,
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
