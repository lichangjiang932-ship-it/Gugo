import { buildMessageTimeline } from '../../../../lib/messageTimeline.js'
import { recordedTurnDuration } from '../../../../lib/modelRequestTiming.js'
import { stripChoices } from '../../../../lib/choices.js'
import { assistantPublicTimeline } from '../../../../lib/assistantPublicTimeline.js'
import { isPreExecutionFailure } from '../../../../lib/chatFlowGuards.js'
import { parseAgentReportSections } from '../../../../../shared/agentReportSections.js'

export function assistantExecutionPresentation(msg, running) {
  const hasStructuredOutcome = msg.meta?.failed === true
    || msg.meta?.interrupted === true
    || msg.meta?.cancelled === true
    || msg.meta?.paused === true
    || (msg.meta?.serverRecoveryBlocked === true && msg.meta?.serverConnectionState === 'blocked')
  // serverPartialText is authoritative model-authored output on terminal turns.
  const authoredContent = hasStructuredOutcome && typeof msg.meta?.serverPartialText === 'string'
    ? msg.meta.serverPartialText
    : msg.content
  const publicView = assistantPublicTimeline(msg, authoredContent)
  const timeline = stableTimelineSegments(publicView.content, publicView.toolCalls)
  const presentation = assistantTimelinePresentation(timeline)
  // A streaming narrative may still be in the execution timeline. Parse that
  // trailing text only when it carries a trajectory, to avoid showing it twice.
  const trailingText = [...timeline].reverse()
    .find((segment) => segment.kind === 'text' && String(segment.text || '').trim())
  const trailingSections = presentation.answer ? null : parseAgentReportSections(String(trailingText?.text || ''))
  const sections = trailingSections?.trajectory.length > 0
    ? trailingSections
    : parseAgentReportSections(presentation.answer)
  const hasExecution = running || presentation.execution.length > 0 || sections.trajectory.length > 0
  return { hasStructuredOutcome, presentation, sections, hasExecution, preExecutionFailure: isPreExecutionFailure(msg) }
}

function finiteOptionalNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

export function executionClock(msg, running) {
  const recorded = recordedTurnDuration(msg.meta)
  const storedStartedAt = finiteOptionalNumber(msg.meta?.turnStartedAt)
  const hasElapsedTime = msg.meta?.executionStarted !== false
    && !isPreExecutionFailure(msg)
    && (running || recorded !== null)
  const elapsedMs = running ? null : recorded ?? 0
  return { hasElapsedTime, elapsedMs, startedAt: storedStartedAt ?? finiteOptionalNumber(msg.timestamp) }
}

export function stableTimelineSegments(content, toolCalls) {
  let previousToolKey = 'start'
  let toolStepOffset = 0
  return buildMessageTimeline(content, toolCalls).map((segment, index) => {
    if (segment.kind === 'tools') {
      const firstCall = segment.calls?.[0]
      const stepOffset = toolStepOffset
      toolStepOffset += segment.calls?.length || 0
      previousToolKey = String(firstCall?.id || `offset-${firstCall?.textOffset ?? index}`)
      return { ...segment, key: `tools:${previousToolKey}`, stepOffset }
    }
    // Tool offsets index the original body. Removing display-only controls
    // before slicing would move every subsequent call into unrelated text.
    return { ...segment, text: stripChoices(segment.text), key: `text-after:${previousToolKey}` }
  }).filter((segment) => segment.kind !== 'text' || segment.text)
}

export function assistantTimelinePresentation(timeline) {
  const normalized = Array.isArray(timeline) ? timeline : []
  const hasTools = normalized.some((segment) => segment.kind === 'tools')
  if (!hasTools) {
    return {
      execution: [],
      answer: normalized.filter((segment) => segment.kind === 'text').map((segment) => segment.text).join(''),
      hasPublicNarration: false,
    }
  }
  const lastToolIndex = normalized.findLastIndex((segment) => segment.kind === 'tools')
  const hasPublicNarration = normalized.some((segment, index) => index < lastToolIndex
    && segment.kind === 'text' && String(segment.text || '').trim())
  const finalTextIndex = normalized.findLastIndex((segment, index) => (
    index > lastToolIndex
    && segment.kind === 'text'
    && String(segment.text || '').trim()
  ))
  if (finalTextIndex < 0) return { execution: normalized, answer: '', hasPublicNarration }
  return {
    execution: normalized.filter((_, index) => index !== finalTextIndex),
    answer: normalized[finalTextIndex].text,
    hasPublicNarration,
  }
}
