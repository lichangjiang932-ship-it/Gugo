function normalizeMemberStatus(rawStatus, fallbackStatus = 'running') {
  const value = String(rawStatus || '').trim().toLowerCase()
  if (value === 'completed' || value === 'success') return 'completed'
  if (value === 'failed' || value === 'error') return 'failed'
  if (value === 'cancelled' || value === 'interrupted') return 'cancelled'
  if (value === 'running' || value === 'in_progress') return 'running'
  if (value === 'pending') return 'pending'
  return fallbackStatus
}

function defaultMemberStatusForCall(callStatus) {
  if (callStatus === 'success') return 'completed'
  if (callStatus === 'error') return 'failed'
  if (callStatus === 'cancelled') return 'cancelled'
  return 'running'
}

function createMemberEntry(index, raw = {}, fallbackStatus = 'running') {
  return {
    index,
    type: String(raw.subagent_type || raw.type || 'general').trim() || 'general',
    role: String(raw.role || raw.description || `subtask ${index + 1}`).trim(),
    description: String(raw.description || raw.prompt || raw.role || `subtask ${index + 1}`).trim(),
    status: normalizeMemberStatus(raw.status, fallbackStatus),
    iteration: 0,
    activeTool: null,
    steps: Array.isArray(raw.steps)
      ? raw.steps.map((step, stepIndex) => ({
          toolCallId: String(step?.toolCallId || `step-${stepIndex + 1}`),
          name: String(step?.name || '').trim(),
          target: String(step?.target || '').trim(),
          status: step?.status || (step?.ok === false ? 'error' : 'success'),
        })).filter((step) => step.name)
      : [],
    durationMs: Number(raw.durationMs) > 0 ? Number(raw.durationMs) : 0,
    result: typeof raw.result === 'string' ? raw.result : '',
    error: typeof raw.error === 'string' ? raw.error : '',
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

export function parseSubagentVisualization({
  args = {},
  result = null,
  liveOutput = '',
  callStatus = 'running',
} = {}) {
  const fallbackStatus = defaultMemberStatusForCall(callStatus)
  const rawTasks = Array.isArray(args?.tasks) && args.tasks.length > 0 ? args.tasks : null
  const members = rawTasks
    ? rawTasks.map((task, index) => createMemberEntry(index, task, callStatus === 'running' ? 'pending' : fallbackStatus))
    : [createMemberEntry(0, args || {}, fallbackStatus)]

  const liveEvents = parseLiveProgressLines(liveOutput)
  for (const event of liveEvents) {
    const member = ensureMember(members, event.index, 'running')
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
      const toolCallId = String(event.toolCallId || `step-${member.steps.length + 1}`)
      member.status = 'running'
      if (name) {
        member.activeTool = { name, target }
        const existing = member.steps.find((step) => step.toolCallId === toolCallId)
        if (!existing) {
          member.steps.push({ toolCallId, name, target, status: 'running' })
        }
      }
    } else if (event.kind === 'tool_result') {
      const toolCallId = String(event.toolCallId || '')
      const ok = event.ok !== false
      const matched = [...member.steps].reverse().find((step) => (
        (toolCallId && step.toolCallId === toolCallId)
        || (step.name === event.name && step.status === 'running')
      ))
      if (matched) matched.status = ok ? 'success' : 'error'
      if (member.activeTool && member.activeTool.name === event.name) {
        member.activeTool = null
      }
    } else if (event.kind === 'member_done') {
      member.status = normalizeMemberStatus(event.status, event.ok ? 'completed' : 'failed')
      member.activeTool = null
      if (Number(event.durationMs) > 0) member.durationMs = Number(event.durationMs)
    }
  }

  const runs = Array.isArray(result?.runs) ? result.runs : null
  if (runs && runs.length > 0) {
    runs.forEach((run, index) => {
      const member = ensureMember(members, index, fallbackStatus)
      if (run?.type) member.type = String(run.type)
      if (run?.description) member.description = String(run.description)
      member.status = normalizeMemberStatus(run?.status, run?.ok === false ? 'failed' : 'completed')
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
  } else if (callStatus !== 'running') {
    for (const member of members) {
      if (member.status === 'running' || member.status === 'pending') {
        member.status = fallbackStatus
      }
      member.activeTool = null
    }
  }

  const completedCount = members.filter((member) => (
    member.status === 'completed' || member.status === 'failed' || member.status === 'cancelled'
  )).length
  const totalSteps = members.reduce((sum, member) => sum + member.steps.length, 0)
  return {
    isParallel: members.length > 1 || result?.parallel === true,
    members,
    completedCount,
    totalCount: members.length,
    totalSteps,
  }
}
