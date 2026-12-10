import { modelContextUsageSchema } from '../../shared/modelContextUsage.js'
import { normalizeModelUsage, normalizeOptionalUsageNumber } from '../../shared/modelUsage.js'
import { modelWireDiagnosticsSchema } from '../../shared/modelWireDiagnostics.js'
import { textTokens as estimateTextTokens } from '../../shared/textTokenEstimate.js'
import { requestTimingSummary } from './modelRequestTiming.js'
import {
  buildCurrentComposition,
  buildTimelinePoints,
  buildTimingBreakdown,
  buildTokenBreakdown,
  callDurationMs,
  classifyToolKind,
  estimateMessageBuckets,
  extractShellProgram,
  isSkillTool,
  isSubagentTool,
} from './sessionStatsMetrics.js'

function recordedDuration(meta) {
  if (meta.streaming || meta.paused || meta.interrupted || meta.serverRecoveryBlocked) return null
  const started = normalizeOptionalUsageNumber(meta.turnStartedAt)
  const completed = normalizeOptionalUsageNumber(meta.turnCompletedAt)
  if (started !== null && completed !== null) return started > 0 && completed >= started ? completed - started : null
  return normalizeOptionalUsageNumber(meta.latency)
}

function reportedUsage(meta) {
  const turn = normalizeModelUsage(meta.turnModelUsage)
  const usage = turn ?? normalizeModelUsage(meta.modelUsage)
  const cacheHitTokens = usage?.cacheHitTokens ?? null
  return {
    usageSource: turn ? 'turn' : usage ? 'legacy' : null,
    inputTokens: usage?.promptTokens ?? null,
    outputTokens: usage?.completionTokens ?? null,
    cacheHitTokens: cacheHitTokens !== null && cacheHitTokens <= usage.promptTokens ? cacheHitTokens : null,
    costUsd: usage?.costUsd ?? null,
  }
}

function requestWireCounts(meta, observation) {
  // Hydrated messages may carry diagnostics without the attempt identity. Do
  // not pair those counts with an input observation from a different request.
  if (observation.requestId === null || observation.physicalAttempt === null
    || meta.modelRequestId !== observation.requestId || meta.modelPhysicalAttempt !== observation.physicalAttempt) return null
  const parsed = modelWireDiagnosticsSchema.safeParse(meta.modelWireDiagnostics)
  if (!parsed.success || !parsed.data.available || parsed.data.truncated) return null
  return { messages: parsed.data.messageCount, toolDefinitions: parsed.data.toolCount }
}

function requestContext(meta, turnIndex) {
  if (!meta?.modelContextUsage) return null
  const parsed = modelContextUsageSchema.safeParse(meta.modelContextUsage)
  if (!parsed.success) return null
  const { inputTokens, inputEstimatedTokens, contextWindow, modelName } = parsed.data
  if (inputTokens === null && inputEstimatedTokens === null) return null
  return { turnIndex, modelName, inputTokens, inputEstimatedTokens, contextWindow, wireCounts: requestWireCounts(meta, parsed.data) }
}

function latestRequestContext(messages, turnCount) {
  let turnIndex = turnCount
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role !== 'assistant') continue
    const context = requestContext(msg.meta, turnIndex)
    if (context) return context
    turnIndex -= 1
  }
  return null
}

function summarizeTools(calls, toolMap, ioCounts, commandMap, counters) {
  let toolCount = 0
  let errorCount = 0
  let toolDurationMs = 0
  let toolTokens = 0
  for (const call of Array.isArray(calls) ? calls : []) {
    if (typeof call?.name !== 'string' || !call.name.trim()) continue
    const name = call.name.trim()
    const isError = call.status === 'error' || call.result?.ok === false
    toolCount += 1
    if (isError) errorCount += 1
    toolDurationMs += callDurationMs(call)
    toolTokens += estimateTextTokens(call?.args ?? call?.arguments ?? '') + estimateTextTokens(call?.result ?? call?.error ?? '')
    const entry = toolMap.get(name) ?? { name, count: 0, errors: 0 }
    entry.count += 1
    if (isError) entry.errors += 1
    toolMap.set(name, entry)

    const kind = classifyToolKind(name)
    if (kind === 'read') ioCounts.read += 1
    else if (kind === 'write') ioCounts.write += 1
    else if (kind === 'search') ioCounts.search += 1
    else if (kind === 'image') ioCounts.image += 1

    const program = extractShellProgram(call)
    if (program) {
      counters.commandRuns += 1
      commandMap.set(program, (commandMap.get(program) || 0) + 1)
    }
    if (isSkillTool(name)) counters.skillLoads += 1
    if (isSubagentTool(name)) counters.subagentCalls += 1
  }
  return { toolCount, errorCount, toolDurationMs, toolTokens }
}

function addRecordedMetric(stats, totalKey, coverageKey, value) {
  if (value === null) return
  stats[totalKey] = (stats[totalKey] ?? 0) + value
  stats.coverage[coverageKey] += 1
}

function addTurnMetrics(stats, turn, cacheDenomRef) {
  if (turn.usageSource === 'turn') stats.coverage.turnUsage += 1
  if (turn.usageSource === 'legacy') stats.coverage.legacyUsage += 1
  addRecordedMetric(stats, 'totalInputTokens', 'input', turn.inputTokens)
  addRecordedMetric(stats, 'totalOutputTokens', 'output', turn.outputTokens)
  addRecordedMetric(stats, 'totalCacheHitTokens', 'cache', turn.cacheHitTokens)
  if (turn.cacheHitTokens !== null && turn.inputTokens !== null && turn.inputTokens > 0) {
    cacheDenomRef.promptTokens += turn.inputTokens
  }
  addRecordedMetric(stats, 'totalDurationMs', 'duration', turn.durationMs)
  addRecordedMetric(stats, 'totalFirstReplyMs', 'firstReply', turn.firstReplyMs)
  stats.totalToolCalls += turn.toolCount
  stats.failedToolCalls += turn.errorCount
}

function turnRecord(msg, index, prompt, userTokens, compactedBefore, toolMap, ioCounts, commandMap, counters) {
  const meta = msg.meta ?? {}
  const timing = requestTimingSummary(meta.modelTiming)
  const answerText = typeof msg.content === 'string' ? msg.content.trim() : ''
  const reasoningText = typeof meta.reasoning === 'string'
    ? meta.reasoning
    : Array.isArray(meta.reasoningTrace)
      ? meta.reasoningTrace.map((entry) => entry?.text || '').join('\n')
      : ''
  const ctxParsed = meta.modelContextUsage ? modelContextUsageSchema.safeParse(meta.modelContextUsage) : null
  const contextInputTokens = ctxParsed?.success
    ? (ctxParsed.data.inputTokens ?? ctxParsed.data.inputEstimatedTokens)
    : null
  const toolSummary = summarizeTools(meta.toolCalls, toolMap, ioCounts, commandMap, counters)
  const hasAnswer = Boolean(answerText) && meta.failed !== true && meta.cancelled !== true && meta.type !== 'context_summary'
  const iterations = Number.isInteger(meta.serverIterations) && meta.serverIterations > 0
    ? meta.serverIterations
    : Math.max(1, toolSummary.toolCount + (hasAnswer ? 1 : 0))
  return {
    index,
    id: msg.id || `turn-${index}`,
    prompt,
    modelName: typeof meta.modelName === 'string' ? meta.modelName : '',
    durationMs: recordedDuration(meta),
    firstReplyMs: timing.firstPublicMs,
    firstProgressMs: timing.firstProgressMs,
    ...reportedUsage(meta),
    ...toolSummary,
    contextInputTokens,
    userTokens,
    answerTokens: estimateTextTokens(answerText),
    reasoningTokens: estimateTextTokens(reasoningText),
    hasAnswer,
    steps: iterations,
    compactedBefore,
    failed: meta.failed === true,
  }
}

export function computeSessionStats(messages = [], options = {}) {
  const list = Array.isArray(messages) ? messages : []
  const stats = {
    totalInputTokens: null, totalOutputTokens: null, totalCacheHitTokens: null,
    totalDurationMs: null, totalFirstReplyMs: null, totalToolCalls: 0, failedToolCalls: 0,
    coverage: { turnUsage: 0, legacyUsage: 0, input: 0, output: 0, cache: 0, duration: 0, firstReply: 0 },
  }
  const toolMap = new Map()
  const commandMap = new Map()
  const ioCounts = { user: 0, read: 0, write: 0, search: 0, image: 0 }
  const contextEvents = { injects: 0, compactions: 0, prunes: 0 }
  const counters = { commandRuns: 0, skillLoads: 0, subagentCalls: 0 }
  const cacheDenomRef = { promptTokens: 0 }
  const turns = []
  let prompt = ''
  let lastUserTokens = 0
  let pendingCompaction = false
  let totalCostUsd = null

  for (const msg of list) {
    if (msg?.role === 'user' && !msg.meta?.steering) {
      ioCounts.user += 1
      const rawContent = typeof msg.content === 'string' ? msg.content : ''
      prompt = rawContent.slice(0, 320).replace(/\s+/g, ' ').trim().slice(0, 80)
      lastUserTokens = estimateTextTokens(rawContent)
      const attachments = Array.isArray(msg.attachments) ? msg.attachments : (Array.isArray(msg.meta?.attachments) ? msg.meta.attachments : [])
      if (attachments.length > 0) contextEvents.injects += 1
      for (const att of attachments) {
        if (/image/iu.test(att?.kind || att?.type || '')) ioCounts.image += 1
      }
      continue
    }
    if (msg?.role !== 'assistant') continue
    if (msg.meta?.type === 'context_summary') {
      contextEvents.compactions += 1
      pendingCompaction = true
    } else if (msg.meta?.compactionArchiveId || Number(msg.meta?.compressedCount) > 0) {
      contextEvents.compactions += 1
    }
    if (msg.meta?.contextInjection) contextEvents.injects += 1
    if (Number(msg.meta?.prunedCount) > 0) contextEvents.prunes += Number(msg.meta.prunedCount)
    if (typeof msg.meta?.skillId === 'string' && msg.meta.skillId.trim()) counters.skillLoads += 1

    const turn = turnRecord(msg, turns.length + 1, prompt, lastUserTokens, pendingCompaction, toolMap, ioCounts, commandMap, counters)
    pendingCompaction = false
    turns.push(turn)
    addTurnMetrics(stats, turn, cacheDenomRef)
    if (turn.costUsd !== null) totalCostUsd = (totalCostUsd ?? 0) + turn.costUsd
  }

  const { totalFirstReplyMs, ...summary } = stats
  const latestContext = latestRequestContext(list, turns.length)
  const buckets = estimateMessageBuckets(list, options.contextUsage || null)
  const totalTokens = summary.totalInputTokens !== null || summary.totalOutputTokens !== null
    ? (summary.totalInputTokens ?? 0) + (summary.totalOutputTokens ?? 0)
    : null
  const cacheHitPercent = summary.totalCacheHitTokens !== null && cacheDenomRef.promptTokens > 0
    ? Math.round((summary.totalCacheHitTokens / cacheDenomRef.promptTokens) * 10000) / 100
    : null
  const timingBreakdown = buildTimingBreakdown(turns)
  const tps = summary.totalOutputTokens !== null && summary.totalOutputTokens > 0 && timingBreakdown.genMs > 0
    ? Math.round((summary.totalOutputTokens / (timingBreakdown.genMs / 1000)) * 10) / 10
    : null
  const stepCount = turns.reduce((sum, turn) => sum + turn.steps, 0)
  const answerCount = turns.filter((turn) => turn.hasAnswer).length
  const topCommands = [...commandMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

  return {
    ...summary,
    turnCount: turns.length,
    stepCount,
    skillLoadCount: counters.skillLoads,
    answerCount,
    contextEvents,
    ioCounts: { ...ioCounts, total: ioCounts.user + ioCounts.read + ioCounts.write + ioCounts.search + ioCounts.image },
    commandExecutions: { runs: counters.commandRuns, top: topCommands },
    subagentSummary: { count: counters.subagentCalls, totalCostUsd },
    totalTokens,
    cacheHitPercent,
    tps,
    latestContext,
    averageFirstReplyMs: stats.coverage.firstReply ? totalFirstReplyMs / stats.coverage.firstReply : null,
    tools: [...toolMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    turns,
    tokenBreakdown: buildTokenBreakdown({
      totalInputTokens: summary.totalInputTokens,
      totalOutputTokens: summary.totalOutputTokens,
      buckets,
    }),
    timingBreakdown,
    currentComposition: buildCurrentComposition({
      latestContext,
      buckets,
      contextUsage: options.contextUsage || null,
      activeModel: options.activeModel || '',
    }),
    timelinePoints: buildTimelinePoints(turns, buckets),
  }
}

export function deduplicateLatestSnapshots(snapshots = []) {
  const seen = new Set()
  const unique = []
  for (const snap of (Array.isArray(snapshots) ? snapshots : [])) {
    const key = String(snap?.filePath || '').toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    unique.push(snap)
  }
  return unique
}
