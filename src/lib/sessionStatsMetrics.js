import { textTokens as estimateTextTokens } from '../../shared/textTokenEstimate.js'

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
const AUTO_COMPACT_RATIO = 0.75
const OUTPUT_RESERVE_RATIO = 0.08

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

function estimateAssistantParts(msg) {
  const text = typeof msg?.content === 'string' ? msg.content : ''
  const reasoning = typeof msg?.meta?.reasoning === 'string'
    ? msg.meta.reasoning
    : Array.isArray(msg?.meta?.reasoningTrace)
      ? msg.meta.reasoningTrace.map((entry) => entry?.text || '').join('\n')
      : ''
  const calls = Array.isArray(msg?.meta?.toolCalls) ? msg.meta.toolCalls : []
  let toolArgsTokens = 0
  let toolResultTokens = 0
  for (const call of calls) {
    const args = call?.args ?? call?.arguments ?? ''
    const result = call?.result ?? call?.error ?? ''
    toolArgsTokens += estimateTextTokens(args)
    toolResultTokens += estimateTextTokens(result)
  }
  return {
    answerTokens: estimateTextTokens(text),
    reasoningTokens: estimateTextTokens(reasoning),
    toolArgsTokens,
    toolResultTokens,
  }
}

export function estimateMessageBuckets(messages = [], contextUsage = null) {
  let user = 0
  let inject = 0
  let assistantAnswers = 0
  let assistantReasoning = 0
  let toolArgs = 0
  let toolResults = 0
  let userImageCount = 0

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg) continue
    if (msg.role === 'user') {
      user += estimateTextTokens(msg.content || '')
      const attachments = Array.isArray(msg.attachments) ? msg.attachments : (Array.isArray(msg.meta?.attachments) ? msg.meta.attachments : [])
      for (const att of attachments) {
        if (/image/iu.test(att?.kind || att?.type || '')) userImageCount += 1
        inject += estimateTextTokens(att?.text || att?.name || '') + (/image/iu.test(att?.kind || att?.type || '') ? 256 : 0)
      }
      continue
    }
    if (msg.role === 'assistant') {
      if (msg.meta?.contextInjection) {
        inject += estimateTextTokens(msg.meta.contextInjection)
      }
      const est = estimateAssistantParts(msg)
      assistantAnswers += est.answerTokens
      assistantReasoning += est.reasoningTokens
      toolArgs += est.toolArgsTokens
      toolResults += est.toolResultTokens
    }
  }

  const system = Number.isFinite(Number(contextUsage?.systemTokens)) ? Math.max(0, Math.round(Number(contextUsage.systemTokens))) : 0
  const tools = Number.isFinite(Number(contextUsage?.toolSpecTokens)) ? Math.max(0, Math.round(Number(contextUsage.toolSpecTokens))) : 0
  const attachmentFallback = Number.isFinite(Number(contextUsage?.attachmentTokens)) ? Math.max(0, Math.round(Number(contextUsage.attachmentTokens))) : 0

  return {
    system,
    tools,
    user,
    inject: Math.max(inject, attachmentFallback),
    assistant: assistantAnswers + assistantReasoning + toolArgs,
    assistantAnswers,
    assistantReasoning,
    toolArgs,
    toolResults,
    userImageCount,
  }
}

function scaleBuckets(entries, targetTotal) {
  const positive = entries.filter((item) => item.raw > 0)
  const rawSum = positive.reduce((sum, item) => sum + item.raw, 0)
  if (targetTotal <= 0 || rawSum <= 0) {
    return entries.map((item) => ({ key: item.key, value: 0, raw: item.raw }))
  }
  const scaled = entries.map((item) => ({
    key: item.key,
    raw: item.raw,
    value: item.raw > 0 ? Math.round((item.raw / rawSum) * targetTotal) : 0,
  }))
  const assigned = scaled.reduce((sum, item) => sum + item.value, 0)
  const largest = scaled.reduce((best, item) => (item.value > (best?.value ?? -1) ? item : best), null)
  if (largest) largest.value = Math.max(0, largest.value + targetTotal - assigned)
  return scaled
}

export function buildTokenBreakdown({ totalInputTokens, totalOutputTokens, buckets }) {
  const input = totalInputTokens ?? 0
  const output = totalOutputTokens ?? 0
  if (input <= 0 && output <= 0) return []

  const inputRaw = [
    { key: 'system', raw: buckets.system },
    { key: 'tools', raw: buckets.tools },
    { key: 'user', raw: Math.max(buckets.user, input > 0 && buckets.system === 0 && buckets.tools === 0 && buckets.toolResults === 0 ? input : 0) },
    { key: 'inject', raw: buckets.inject },
    { key: 'toolCalls', raw: buckets.toolResults + buckets.toolArgs },
  ]
  const outputRaw = [
    { key: 'thinking', raw: buckets.assistantReasoning },
    { key: 'answers', raw: buckets.assistantAnswers },
    { key: 'toolCalls', raw: buckets.toolArgs },
  ]
  const scaledIn = scaleBuckets(inputRaw, input)
  const scaledOut = scaleBuckets(
    outputRaw.some((item) => item.raw > 0) ? outputRaw : [{ key: 'answers', raw: output }],
    output,
  )
  const merged = new Map()
  for (const item of [...scaledIn, ...scaledOut]) {
    merged.set(item.key, (merged.get(item.key) || 0) + item.value)
  }
  const order = ['system', 'tools', 'user', 'inject', 'toolCalls', 'thinking', 'answers']
  return order
    .map((key) => ({ key, value: merged.get(key) || 0 }))
    .filter((item) => item.value > 0)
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
    const tools = Math.min(turn.toolDurationMs || 0, remainingAfterTtft)
    if (tools > 0) {
      toolMs += tools
      toolRuns += turn.toolCount
      spans.push({ kind: 'tools', durationMs: tools, turnIndex: turn.index })
    }
    const gen = Math.max(0, remainingAfterTtft - tools)
    if (gen > 0) {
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
  return { totalMs, slices, spans, genMs: reasoningMs + textMs }
}

export function buildCurrentComposition({ latestContext, buckets, contextUsage, activeModel }) {
  if (!latestContext) return null
  const totalTokens = latestContext.inputTokens ?? latestContext.inputEstimatedTokens
  if (totalTokens === null) return null
  const windowTokens = latestContext.contextWindow
  const pct = windowTokens && windowTokens > 0 ? (totalTokens / windowTokens) * 100 : null

  const rawParts = [
    { key: 'system', raw: buckets.system },
    { key: 'tools', raw: buckets.tools },
    { key: 'user', raw: buckets.user },
    { key: 'inject', raw: buckets.inject },
    { key: 'assistant', raw: buckets.assistant },
    { key: 'tool', raw: buckets.toolResults },
  ]
  const hasAnyRaw = rawParts.some((item) => item.raw > 0)
  const parts = hasAnyRaw
    ? scaleBuckets(rawParts, totalTokens).filter((item) => item.value > 0)
    : (totalTokens > 0 ? [{ key: 'assistant', value: totalTokens, raw: totalTokens }] : [])

  let reserve = null
  if (windowTokens && windowTokens > 0) {
    const threshold = Math.round(windowTokens * AUTO_COMPACT_RATIO)
    const output = Math.round(windowTokens * OUTPUT_RESERVE_RATIO)
    const headroom = Math.max(0, windowTokens - threshold - output)
    reserve = { threshold, headroom, output }
  }

  return {
    turnIndex: latestContext.turnIndex,
    modelName: latestContext.modelName || activeModel || '',
    tokens: totalTokens,
    reportedInputTokens: latestContext.inputTokens,
    estimatedInputTokens: latestContext.inputEstimatedTokens,
    window: windowTokens,
    pct,
    isEstimated: latestContext.inputTokens === null,
    wireCounts: latestContext.wireCounts,
    parts,
    reserve,
    hasLiveBreakdown: Boolean(contextUsage && (buckets.system > 0 || buckets.tools > 0)),
  }
}

export function buildTimelinePoints(turns = [], buckets = null) {
  let prevTotal = 0
  return turns.map((turn) => {
    const input = turn.inputTokens ?? turn.contextInputTokens ?? 0
    const output = turn.outputTokens ?? 0
    const total = input > 0 ? input : output
    const delta = total - prevTotal
    prevTotal = total

    const baseParts = [
      { key: 'system', raw: buckets?.system || 0 },
      { key: 'tools', raw: buckets?.tools || 0 },
      { key: 'user', raw: Math.max(1, turn.userTokens || 0) },
      { key: 'assistant', raw: (turn.answerTokens || 0) + (turn.reasoningTokens || 0) },
      { key: 'tool', raw: turn.toolTokens || 0 },
    ]
    const parts = total > 0
      ? scaleBuckets(baseParts, total).filter((item) => item.value > 0)
      : []

    const cachePct = turn.cacheHitTokens !== null && turn.inputTokens > 0
      ? Math.round((turn.cacheHitTokens / turn.inputTokens) * 1000) / 10
      : null

    return {
      ...turn,
      displayTokens: total,
      deltaTokens: delta,
      cachePct,
      parts,
    }
  })
}
