import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import MarkdownRenderer from '../../../../components/MarkdownRenderer.jsx'
import { executionClock } from './timelinePresentation.js'
import { executionResultSummary } from '../../../../lib/executionResultSummary.js'
import { toolCallLabel } from '../../../../lib/toolCallPresentation.js'
import WorkBatch from './WorkBatch.jsx'
import { ToolCallTrace } from '../ActivityTraces.jsx'

export function TimelineSegments({ artifacts, onLinkClick, onOpenArtifact, segments, streaming, workspacePath = '' }) {
  const plan = segments.flatMap(segment => segment.calls || []).find(c=>c.name === 'manage_todos' && c.status === 'success')
  const Batch = plan ? WorkBatch : ToolCallTrace
  return segments.map((segment, index) => segment.kind === 'tools' ? (
    <Batch
      firstPlanId={plan?.id}
      hasIntro={segments[index-1]?.kind === 'text'}
      live={streaming && index === segments.length-1}
      key={segment.key}
      calls={segment.calls}
      stepOffset={segment.stepOffset}
      artifacts={artifacts}
      onOpenArtifact={onOpenArtifact}
      workspacePath={workspacePath}
    />
  ) : (
    <MarkdownRenderer
      key={segment.key}
      artifactReferences={artifacts}
      streaming={streaming && index === segments.length - 1}
      onLinkClick={onLinkClick}
    >
      {segment.text}
    </MarkdownRenderer>
  ))
}

export function ExecutionDisclosure({ children, hasExecution, msg, running, preserveNarration = false, t }) {
  const [expanded, setExpanded] = useState(running || preserveNarration)
  const wasRunning = useRef(running)
  // Once the reader opens or closes the fold themselves, their choice stands:
  // collapsing a timeline someone is reading at the moment the turn ends is a
  // worse failure than leaving it open.
  const userTouched = useRef(false)
  const contentId = useId()
  const [fallbackStartedAt] = useState(() => Date.now())
  const { hasElapsedTime, elapsedMs, startedAt } = executionClock(msg, running)
  const elapsed = useElapsedMilliseconds({ elapsedMs, running, startedAt: startedAt ?? fallbackStartedAt })
  const elapsedLabel = hasElapsedTime ? t('chatMessages.elapsed', { value: formatTaskDuration(elapsed, t) }) : ''
  const toolCount = Array.isArray(msg.meta?.toolCalls) ? msg.meta.toolCalls.length : 0
  // An approval is scoped to the turn: naming a step would be a guess.
  const approvals = Object.values(msg.meta?.pendingApprovals || {})
  const approvalLabel = (unverified) => [...new Set(approvals
    .filter((entry) => (entry?.unverified === true) === unverified)
    .map((entry) => String(entry?.toolName || '')).filter(Boolean))]
    .map((name) => toolCallLabel(name, t)).join(t('toolActivity.kindCountSeparator'))
  const pendingNames = approvalLabel(false)
  const unverifiedNames = approvalLabel(true)
  const label = [
    t('chatMessages.execution'),
    hasElapsedTime ? formatTaskDuration(elapsed, t) : '',
    toolCount > 0 ? t('chatMessages.executionToolCount', { count: toolCount }) : '',
    pendingNames ? t('chatMessages.executionApprovalPending', { name: pendingNames }) : '',
    unverifiedNames ? t('chatMessages.executionApprovalUnverified', { name: unverifiedNames }) : '',
  ].filter(Boolean).join(' · ')
  // Collapsed, the fold owes the reader a one-line outcome. Expanded, the tool
  // cards are the outcome, so the summary would only repeat them.
  const resultSummary = !running && !expanded ? executionResultSummary(msg.meta?.toolCalls, t) : ''

  useEffect(() => {
    // Public narration is part of the conversation, not diagnostic detail.
    // Keep it readable after completion/cancellation. A tool-only history can
    // still fold once, unless the reader already made that call themselves.
    if (running && !wasRunning.current) setExpanded(true)
    if (!running && wasRunning.current && !preserveNarration && !userTouched.current) setExpanded(false)
    wasRunning.current = running
  }, [running, preserveNarration])

  if (!hasExecution) {
    return elapsedLabel
      ? <div className="chat-task-duration" data-testid="task-duration-header">{elapsedLabel}</div>
      : null
  }

  return (
    <section className="chat-execution-disclosure" data-running={running || undefined}>
      <button
        type="button"
        className="chat-execution-toggle"
        data-testid="execution-toggle"
        aria-controls={contentId}
        aria-expanded={expanded}
        onClick={() => {
          userTouched.current = true
          setExpanded((value) => !value)
        }}
      >
        <span data-testid="task-duration-header">{label}</span>
        {resultSummary && <span className="chat-execution-result" data-testid="execution-result-summary"> · {resultSummary}</span>}
        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>
      {expanded && <div id={contentId} className="chat-execution-content" data-testid="execution-content">
        {children}
      </div>}
    </section>
  )
}

function useElapsedMilliseconds({ elapsedMs, running, startedAt }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running || elapsedMs !== null) return undefined
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [elapsedMs, running])
  return elapsedMs !== null ? elapsedMs : Math.max(0, now - startedAt)
}

function formatTaskDuration(milliseconds, t) {
  const normalizedMilliseconds = Math.max(0, Number(milliseconds) || 0)
  if (normalizedMilliseconds < 1000) return t('chatMessages.durationLessThanSecond')
  const totalSeconds = Math.floor(normalizedMilliseconds / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0
    ? t('chatMessages.durationMinutesSeconds', { minutes, seconds })
    : t('chatMessages.durationSeconds', { seconds })
}
