function finiteNonNegative(value) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? num : 0
}

function durationForMessage(msg) {
  const latency = Number(msg?.meta?.latency)
  if (Number.isFinite(latency) && latency >= 0) return latency
  const started = Number(msg?.meta?.turnStartedAt)
  const completed = Number(msg?.meta?.turnCompletedAt)
  if (Number.isFinite(started) && Number.isFinite(completed) && completed >= started) {
    return completed - started
  }
  return 0
}

export function computeSessionStats(messages = []) {
  const list = Array.isArray(messages) ? messages : []
  let turnCount = 0
  let totalDurationMs = 0
  let totalToolCalls = 0
  let failedToolCalls = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCacheHitTokens = 0
  let cacheTrackedInputTokens = 0
  const toolMap = new Map()
  const turns = []

  let lastUserPrompt = ''
  for (const msg of list) {
    if (!msg) continue
    if (msg.role === 'user') {
      lastUserPrompt = String(msg.content || '').replace(/\s+/g, ' ').trim()
      continue
    }
    if (msg.role !== 'assistant') continue

    turnCount += 1
    const durationMs = durationForMessage(msg)
    totalDurationMs += durationMs

    const usage = msg.meta?.turnModelUsage || msg.meta?.modelUsage || {}
    const inputTokens = finiteNonNegative(usage.promptTokens ?? msg.meta?.modelContextUsage?.inputTokens)
    const outputTokens = finiteNonNegative(usage.completionTokens)
    const cacheHit = finiteNonNegative(usage.cacheHitTokens)
    totalInputTokens += inputTokens
    totalOutputTokens += outputTokens
    const turnHasCache = inputTokens > 0 && usage.cacheHitTokens !== undefined && usage.cacheHitTokens !== null
    const turnCacheHitRate = turnHasCache ? Math.round((Math.min(cacheHit, inputTokens) / inputTokens) * 100) : null
    if (turnHasCache) {
      cacheTrackedInputTokens += inputTokens
      totalCacheHitTokens += Math.min(cacheHit, inputTokens)
    }

    const calls = Array.isArray(msg.meta?.toolCalls) ? msg.meta.toolCalls : []
    let turnErrors = 0
    for (const call of calls) {
      totalToolCalls += 1
      const isErr = call?.status === 'error' || call?.result?.ok === false
      if (isErr) {
        failedToolCalls += 1
        turnErrors += 1
      }
      const name = String(call?.name || 'tool')
      const callDuration = finiteNonNegative(call?.durationMs ?? call?.latency)
      const prev = toolMap.get(name) || { name, count: 0, errors: 0, totalDurationMs: 0 }
      prev.count += 1
      if (isErr) prev.errors += 1
      prev.totalDurationMs += callDuration
      toolMap.set(name, prev)
    }

    turns.push({
      index: turnCount,
      id: msg.id || `turn-${turnCount}`,
      prompt: lastUserPrompt.slice(0, 80),
      modelName: String(msg.meta?.modelName || ''),
      durationMs,
      toolCount: calls.length,
      errorCount: turnErrors,
      inputTokens,
      outputTokens,
      cacheHitTokens: turnHasCache ? Math.min(cacheHit, inputTokens) : 0,
      cacheHitRate: turnCacheHitRate,
      failed: msg.meta?.failed === true,
    })
  }

  const tools = [...toolMap.values()]
    .map((entry) => ({
      ...entry,
      avgDurationMs: entry.count > 0 ? Math.round(entry.totalDurationMs / entry.count) : 0,
    }))
    .sort((a, b) => b.count - a.count || b.totalDurationMs - a.totalDurationMs)

  const toolSuccessRate = totalToolCalls > 0
    ? Math.round(((totalToolCalls - failedToolCalls) / totalToolCalls) * 100)
    : null
  const cacheHitRate = cacheTrackedInputTokens > 0
    ? Math.round((totalCacheHitTokens / cacheTrackedInputTokens) * 100)
    : null

  return {
    turnCount,
    totalDurationMs,
    totalToolCalls,
    failedToolCalls,
    toolSuccessRate,
    totalInputTokens,
    totalOutputTokens,
    totalCacheHitTokens,
    cacheTrackedInputTokens,
    cacheHitRate,
    tools,
    turns,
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
