const READ_TOOLS = new Set([
  'read_file', 'list_directory', 'inspect_file', 'read_document', 'read_pdf',
  'read_spreadsheet', 'read_pptx', 'get_file_outline', 'view_file',
])
const WRITE_TOOLS = new Set([
  'write_file', 'edit_file', 'apply_patch', 'delete_file', 'move_file', 'rename_file',
  'create_pptx', 'create_docx', 'create_xlsx', 'create_pdf', 'create_html',
  'make_directory', 'rewind_files',
])
const SEARCH_TOOLS = new Set([
  'grep_search', 'grep', 'glob', 'find_files', 'search_files', 'search_workspace',
  'web_search', 'fetch_url', 'search_tools', 'code_search', 'list_files',
])
const IMAGE_TOOLS = new Set([
  'generate_image', 'edit_image', 'inspect_visual_artifact', 'capture_screenshot', 'take_screenshot',
])
const SHELL_TOOLS = new Set(['bash_exec', 'run_command', 'shell', 'exec', 'powershell', 'pwsh', 'terminal'])
const SKILL_TOOLS = new Set(['load_skill', 'use_skill', 'activate_skill'])
const SUBAGENT_TOOLS = new Set(['Agent', 'agent', 'spawn_subagent', 'invoke_subagent', 'delegate_task'])

const COMMAND_WRAPPERS = new Set(['env', 'sudo', 'npx', 'cmd', 'cmd.exe', 'sh', 'bash', 'pwsh', 'powershell', 'powershell.exe'])

function parseToolArgs(call) {
  const raw = call?.args ?? call?.arguments ?? call?.function?.arguments
  if (!raw) return null
  if (typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return { command: raw }
  }
}

export function extractShellProgram(call) {
  if (!SHELL_TOOLS.has(String(call?.name || '').trim())) return null
  const args = parseToolArgs(call)
  const rawCmd = String(args?.command || args?.cmd || args?.script || '').trim()
  if (!rawCmd) return null
  const firstSegment = rawCmd.split(/(?:\r?\n|&&|\|\||;|\|)/u)[0].trim()
  const tokens = firstSegment.match(/(?:"[^"]*"|'[^']*'|\S+)/gu) || []
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^['"]|['"]$/gu, '')
    if (!token || /^[A-Za-z_]\w*=/u.test(token) || token.startsWith('$env:')) continue
    const base = token.split(/[\\/]/u).pop().replace(/\.(?:exe|cmd|bat|ps1)$/iu, '')
    if (!base) continue
    if (COMMAND_WRAPPERS.has(base.toLowerCase()) && tokens.length > 1) continue
    return base.slice(0, 40)
  }
  return null
}

export function classifyToolKind(name) {
  const clean = String(name || '').trim()
  if (!clean) return 'other'
  if (IMAGE_TOOLS.has(clean) || /image|screenshot|visual/iu.test(clean)) return 'image'
  if (READ_TOOLS.has(clean) || /^(?:read_|get_|list_|inspect_|view_)/iu.test(clean)) return 'read'
  if (WRITE_TOOLS.has(clean) || /^(?:write_|edit_|create_|delete_|apply_patch|update_|save_)/iu.test(clean)) return 'write'
  if (SEARCH_TOOLS.has(clean) || /^(?:grep|glob|find_|search_|web_search|fetch_)/iu.test(clean)) return 'search'
  return 'other'
}

export function isSkillTool(name) {
  return SKILL_TOOLS.has(String(name || '').trim())
}

export function isSubagentTool(name) {
  return SUBAGENT_TOOLS.has(String(name || '').trim())
}

export function callDurationMs(call) {
  const start = Number(call?.startedAt)
  const end = Number(call?.completedAt)
  if (Number.isFinite(start) && Number.isFinite(end) && start > 0 && end >= start) {
    return end - start
  }
  const direct = Number(call?.durationMs)
  return Number.isFinite(direct) && direct >= 0 ? direct : 0
}

function coveredMs(windows) {
  let end = 0
  let total = 0
  for (const [start, stop] of windows.sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, stop - Math.max(end, start))
    end = Math.max(end, stop)
  }
  return total
}

export function executionIntervals(meta) {
  const start = Number(meta.turnStartedAt) || 0
  const end = Number(meta.turnCompletedAt) || Infinity
  const intervals = []
  let unanchored = 0
  const collect = record => {
    const from = Number(record?.startedAt)
    const until = Number(record?.completedAt)
    if (!(from > 0 && until >= from)) return false
    if (until > start && from < end) intervals.push([Math.max(from, start), Math.min(until, end)])
    return true
  }
  for (const wait of Array.isArray(meta.approvalIntervals) ? meta.approvalIntervals : []) collect(wait)
  const approvalWaitMs = coveredMs(intervals)
  for (const call of Array.isArray(meta.toolCalls) ? meta.toolCalls : []) {
    if (call?.name && !collect(call)) unanchored += callDurationMs(call)
  }
  // Tool timestamps can straddle the approval itself or another parallel tool.
  return { approvalWaitMs, toolDurationMs: coveredMs(intervals) - approvalWaitMs + unanchored }
}

export function buildTokenBreakdown({ totalInputTokens, totalOutputTokens }) {
  return [
    { key: 'input', value: totalInputTokens },
    { key: 'output', value: totalOutputTokens },
  ].filter((item) => item.value !== null)
}

export function buildTimingBreakdown(turns = []) {
  let totalMs = 0
  let ttftMs = 0
  let reasoningMs = 0
  let textMs = 0
  let toolMs = 0
  let otherMs = 0
  let ttftCalls = 0
  let reasoningBlocks = 0
  let textBlocks = 0
  let toolRuns = 0
  let timedTokens = 0
  let timedGenerationMs = 0
  const spans = []

  for (const turn of turns) {
    const dur = turn.durationMs
    if (dur === null || dur <= 0) continue
    totalMs += dur
    const ttft = turn.firstReplyMs !== null ? Math.min(turn.firstReplyMs, dur) : 0
    if (ttft > 0) {
      ttftMs += ttft
      ttftCalls += 1
      spans.push({ kind: 'ttft', durationMs: ttft, turnIndex: turn.index })
    }
    const remainingAfterTtft = Math.max(0, dur - ttft)
    const wait = Math.min(turn.approvalWaitMs || 0, remainingAfterTtft)
    if (wait > 0) {
      otherMs += wait
      spans.push({ kind: 'other', durationMs: wait, turnIndex: turn.index })
    }
    const tools = Math.min(turn.toolDurationMs || 0, remainingAfterTtft - wait)
    if (tools > 0) {
      toolMs += tools
      toolRuns += turn.toolCount
      spans.push({ kind: 'tools', durationMs: tools, turnIndex: turn.index })
    }
    const gen = Math.max(0, remainingAfterTtft - tools - wait)
    if (gen > 0) {
      if (turn.outputTokens > 0) {
        timedTokens += turn.outputTokens
        timedGenerationMs += gen
      }
      const rTok = turn.reasoningTokens || 0
      const aTok = turn.answerTokens || 0
      if (rTok > 0 && aTok > 0) {
        const rShare = Math.round(gen * (rTok / (rTok + aTok)))
        const tShare = gen - rShare
        if (rShare > 0) {
          reasoningMs += rShare
          reasoningBlocks += 1
          spans.push({ kind: 'reasoning', durationMs: rShare, turnIndex: turn.index })
        }
        if (tShare > 0) {
          textMs += tShare
          textBlocks += 1
          spans.push({ kind: 'text', durationMs: tShare, turnIndex: turn.index })
        }
      } else if (rTok > 0) {
        reasoningMs += gen
        reasoningBlocks += 1
        spans.push({ kind: 'reasoning', durationMs: gen, turnIndex: turn.index })
      } else if (aTok > 0 || turn.outputTokens > 0) {
        textMs += gen
        textBlocks += 1
        spans.push({ kind: 'text', durationMs: gen, turnIndex: turn.index })
      } else {
        otherMs += gen
        spans.push({ kind: 'other', durationMs: gen, turnIndex: turn.index })
      }
    }
  }

  const slices = [
    { key: 'ttft', ms: ttftMs, count: ttftCalls },
    { key: 'reasoning', ms: reasoningMs, count: reasoningBlocks },
    { key: 'text', ms: textMs, count: textBlocks },
    { key: 'tools', ms: toolMs, count: toolRuns },
    { key: 'other', ms: otherMs, count: 0 },
  ]
  return { totalMs, slices, spans, genMs: reasoningMs + textMs, timedTokens, timedGenerationMs }
}

export function buildCurrentComposition(latestContext) {
  if (!latestContext) return null
  const { turnIndex, modelName, inputTokens, inputEstimatedTokens, contextWindow, wireCounts } = latestContext
  const tokens = inputTokens ?? inputEstimatedTokens
  return {
    turnIndex,
    modelName,
    tokens,
    reportedInputTokens: inputTokens,
    estimatedInputTokens: inputEstimatedTokens,
    window: contextWindow,
    pct: tokens === null || contextWindow === null ? null : (tokens / contextWindow) * 100,
    isEstimated: inputTokens === null && inputEstimatedTokens !== null,
    wireCounts,
  }
}

export function buildTimelinePoints(turns = []) {
  return turns.map((turn, index) => {
    const previous = turns[index - 1]
    const input = turn.inputTokens
    // A turn total and a last-request-only report cover different work.
    const comparable = input !== null && previous && previous.inputTokens !== null
      && previous.usageSource === turn.usageSource
    const cachePct = turn.cacheHitTokens !== null && input > 0
      ? Math.round((turn.cacheHitTokens / input) * 1000) / 10
      : null
    return {
      ...turn,
      displayTokens: input,
      deltaTokens: comparable ? input - previous.inputTokens : null,
      cachePct,
    }
  })
}
