import { projectConfirmedFileCopies } from './contextMicroCompaction.js'
import { projectDrafts } from './loop/textDraft.js'
import { applyRollingToolResultBudget } from './contextCompactionMetrics.js'

// Project verified draft pairs before any receipt can be shortened. Only the
// provider view uses these reductions, including after a summary replaces a prefix.
export function projectCompactionMessages(messages, {
  draftTurn, contextWindow, activeContextTokens, rolling = true, useCurrentProjection = true,
}) {
  const projected = projectDrafts(messages, draftTurn)
  const rollingToolResults = rolling && projected.some((message) => message?.role === 'tool')
    ? applyRollingToolResultBudget(projected, { contextWindow, activeContextTokens, legacyPaths: !useCurrentProjection })
    : { messages: projected, compactedCount: 0, supersededCount: 0 }
  if (!useCurrentProjection || !draftTurn) return { projected, rollingToolResults }
  const outbound = projectConfirmedFileCopies(rollingToolResults.messages)
  if (outbound === rollingToolResults.messages) return { projected, rollingToolResults }
  // Apply the same argument savings to the pre-rolling estimate so historical
  // writes alone cannot trigger an unnecessary summary model request.
  const beforeRolling = projected.map((message, index) => message?.role === 'assistant' ? outbound[index] : message)
  return { projected: beforeRolling, rollingToolResults: { ...rollingToolResults, messages: outbound } }
}
