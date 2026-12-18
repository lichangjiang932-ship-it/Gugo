import { memberOutcome, restoreBatchSummary } from '../../shared/subagentOutcome.js'

export function memberNeedsAttention(member) {
  return !['completed', 'pending', 'running'].includes(member.status)
}

function defaultMemberStatusForCall(callStatus) {
  if (callStatus === 'success') return 'unknown'
  if (callStatus === 'error') return 'failed'
  if (callStatus === 'cancelled') return 'cancelled'
  return 'running'
}

function createMemberEntry(index, request, fallbackStatus = 'running') {
  // A model-supplied task describes intent. Only events and receipts can
  // supply status, duration, steps or output.
  const raw = request || {}
  return {
    index,
    type: String(raw.subagent_type || raw.type || 'general').trim() || 'general',
    role: String(raw.role || raw.description || `subtask ${index + 1}`).trim(),
    description: String(raw.description || raw.prompt || raw.role || `subtask ${index + 1}`).trim(),
    status: fallbackStatus,
    iteration: 0,
    activeTool: null,
    steps: [],
    durationMs: 0,
    result: '',
    error: '',
  }
}

function parseLiveProgressLines(liveOutput) {
  if (typeof liveOutput !== 'string' || !liveOutput.trim()) return []
  const events = []
  for (const rawLine of liveOutput.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && typeof parsed.kind === 'string') {
        events.push(parsed)
      }
    } catch {
      // Ignore partial or non-JSON lines while streaming.
    }
  }
  return events
}

function ensureMember(members, index, fallbackStatus) {
  const safeIndex = Number.isInteger(index) && index >= 0 ? index : 0
  while (members.length <= safeIndex) {
    members.push(createMemberEntry(members.length, {}, fallbackStatus))
  }
  return members[safeIndex]
}

export function formatSubagentDurationMs(durationMs) {
  const ms = Number(durationMs)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

function applyDependencies(member, source) {
  const numbers = values => Array.isArray(values) ? values.filter(n => Number.isSafeInteger(n) && n > 0 && n <= member.index) : []
  if (typeof source?.assignedModel === 'string') member.assignedModel = source.assignedModel.slice(0, 200)
  if (source?.dependsOn) member.dependsOn = numbers(source.dependsOn)
  if (source?.blockedBy) member.blockedBy = numbers(source.blockedBy)
  if (source?.synthesis === true || source?.mergeFindings === true) member.synthesis = true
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

export function parseSubagentVisualization({
  args = {},
  result = null,
  liveOutput = '',
  callStatus = 'running',
} = {}) {
  const rawTasks = Array.isArray(args?.tasks) && args.tasks.length > 0 ? args.tasks : null
  const fallbackStatus = rawTasks?.length > 1 && callStatus === 'error' ? 'unknown' : defaultMemberStatusForCall(callStatus)
  const members = rawTasks
    ? rawTasks.map((task, index) => createMemberEntry(index, task, callStatus === 'running' ? 'pending' : fallbackStatus))
    : [createMemberEntry(0, args || {}, fallbackStatus)]

  members.forEach((member, index) => applyDependencies(member, rawTasks?.[index]))
  let liveParallel
  const liveEvents = parseLiveProgressLines(liveOutput)
  for (const event of liveEvents) {
    // A clipped stream may begin in the middle of a team. Never expand a
    // sparse array from an unchecked member index.
    if (!Number.isSafeInteger(event.index) || event.index < 0 || event.index >= Math.max(256, members.length)) continue
    if (typeof event.parallel === 'boolean') liveParallel = event.parallel
    const member = ensureMember(members, event.index, 'running')
    if (member.settled) continue
    applyDependencies(member, event)
    if (event.kind === 'member_start') {
      if (event.type) member.type = String(event.type)
      if (event.role) member.role = String(event.role)
      if (event.description) member.description = String(event.description)
      member.status = 'running'
    } else if (event.kind === 'model_request') {
      member.status = 'running'
      member.iteration = Math.max(member.iteration, (Number(event.iteration) || 0) + 1)
      member.activeTool = null
    } else if (event.kind === 'tool_start') {
      const name = String(event.name || '').trim()
      const target = String(event.target || '').trim()
      const toolCallId = progressToolId(event.toolCallId)
      member.status = 'running'
      if (name && (!toolCallId || !member.steps.some(step => step.toolCallId === toolCallId))) {
        member.activeTool = { name, target }
        member.steps.push({ toolCallId, name, target, status: 'running' })
      }
    } else if (event.kind === 'tool_result') {
      if (typeof event.ok !== 'boolean') continue
      const toolCallId = progressToolId(event.toolCallId)
      const name = String(event.name || '').trim()
      const matched = pendingProgressStep(member.steps, toolCallId, name)
      if (matched) {
        matched.status = event.ok ? 'success' : 'error'
        if (member.activeTool) {
          const latest = member.steps.findLast(step => step.status === 'running')
          member.activeTool = latest ? { name: latest.name, target: latest.target } : null
        }
      }
    } else if (event.kind === 'member_done') {
      member.status = memberOutcome(event)
      member.settled = true
      member.activeTool = null
      if (Number(event.durationMs) > 0) member.durationMs = Number(event.durationMs)
    }
  }

  const compact = restoreBatchSummary(result?.batchOutcome)
  const runs = Array.isArray(result?.runs) && result.runs.length ? result.runs
    : compact?.states.map(status => ({ status })) || result?.team?.members
  if (Array.isArray(runs) && runs.length > 0) {
    runs.forEach((run, index) => {
      const member = ensureMember(members, index, fallbackStatus)
      if (run?.type) member.type = String(run.type)
      if (run?.description) member.description = String(run.description)
      applyDependencies(member, run)
      member.status = memberOutcome(run)
      member.activeTool = null
      if (Number(run?.durationMs) > 0) member.durationMs = Number(run.durationMs)
      if (typeof run?.result === 'string' && run.result) member.result = run.result
      if (typeof run?.error === 'string' && run.error) member.error = run.error
      if (Array.isArray(run?.steps) && run.steps.length > 0) {
        member.steps = run.steps.map((step, stepIndex) => ({
          toolCallId: String(step?.toolCallId || `step-${stepIndex + 1}`),
          name: String(step?.name || '').trim(),
          target: String(step?.target || '').trim(),
          status: step?.status || (step?.ok === false ? 'error' : 'success'),
        })).filter((step) => step.name)
      }
    })
  }
  if (callStatus !== 'running') {
    for (const member of members) {
      if (member.status === 'running' || member.status === 'pending') {
        member.status = fallbackStatus
      }
      member.activeTool = null
    }
  }

  const completedCount = members.filter(member => member.status === 'completed').length
  const attentionCount = members.filter(memberNeedsAttention).length
  const totalSteps = members.reduce((sum, member) => sum + member.steps.length, 0)
  return {
    isParallel: typeof result?.parallel === 'boolean' ? result.parallel : liveParallel ?? members.length > 1,
    members,
    completedCount,
    attentionCount,
    totalCount: members.length,
    totalSteps,
  }
}
