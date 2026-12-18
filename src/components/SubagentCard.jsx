import { ChevronDown } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useT } from '../i18n/I18nProvider.jsx'
import { restoreBatchSummary } from '../../shared/subagentOutcome.js'
import { formatSubagentDurationMs, memberNeedsAttention, parseSubagentVisualization } from '../lib/subagentProgress.js'

function parseJson(value, fallback = {}) {
  if (value && typeof value === 'object') return value
  try { return JSON.parse(value || '{}') ?? fallback } catch { return fallback }
}

function formatValue(value, fallback) {
  if (value == null || value === '') return fallback
  if (typeof value === 'string') return value
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

function LiveElapsedBadge({ active }) {
  const [elapsedSec, setElapsedSec] = useState(0)
  useEffect(() => {
    if (!active) return undefined
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [active])
  if (!active || elapsedSec <= 0) return null
  return <span className="chat-subagent-meta-pill">{elapsedSec}s</span>
}

function memberStatusLabel(status, t) {
  if (status === 'completed') return t('chatMessages.teamCompleted')
  if (status === 'failed') return t('chatMessages.toolFailed')
  if (status === 'cancelled') return t('chatMessages.toolStopped')
  if (status === 'pending') return t('chatMessages.subagentPending')
  if (status === 'paused') return t('chatMessages.teamPaused')
  if (status === 'interrupted') return t('chatMessages.teamInterrupted')
  if (status === 'skipped') return t('chatMessages.teamSkipped')
  if (status === 'needs_verification') return t('chatMessages.teamVerify')
  if (status === 'unknown') return t('chatMessages.teamUnknown')
  return t('chatMessages.toolRunning')
}

function SubagentStepChip({ step }) {
  const label = step.target ? `${step.name} · ${step.target}` : step.name
  return (
    <span
      className="chat-subagent-step-chip"
      data-step-status={step.status || 'success'}
      title={label}
    >
      <span className="chat-subagent-step-dot" aria-hidden="true" />
      <span className="chat-subagent-step-name">{step.name}</span>
      {step.target && <span className="chat-subagent-step-target">{step.target}</span>}
    </span>
  )
}

function SubagentMemberLane({ member, index, handoff, showTeamDetails, t }) {
  const durationLabel = formatSubagentDurationMs(member.durationMs)
  const activeHint = member.status === 'running'
    ? (member.activeTool?.name
        ? t('chatMessages.subagentActiveTool', { tool: member.activeTool.name })
        : t('chatMessages.subagentThinking'))
    : ''
  return (
    <div
      className="chat-subagent-lane"
      data-testid="subagent-member-lane"
      data-member-status={member.status}
    >
      <div className="chat-subagent-lane-head">
        <span className="chat-subagent-dot" data-member-status={member.status} aria-hidden="true" />
        {showTeamDetails && <span className="chat-subagent-lane-index">#{index + 1}</span>}
        <span className="chat-subagent-lane-type">{member.type}</span>
        <span className="chat-subagent-lane-desc" title={member.description}>{member.description}</span>
        <div className="chat-subagent-lane-meta">
          {activeHint && <span className="chat-subagent-active-hint">{activeHint}</span>}
          {member.steps.length > 0 && (
            <span className="chat-subagent-meta-pill">
              {t('chatMessages.subagentStepCount', { count: member.steps.length })}
            </span>
          )}
          {durationLabel && <span className="chat-subagent-meta-pill">{durationLabel}</span>}
          <span className="chat-subagent-lane-status" data-member-status={member.status}>
            {memberStatusLabel(member.status, t)}
          </span>
        </div>
      </div>

      {member.assignedModel && <div className="truncate text-xs text-ink-fade" title={member.assignedModel}>{member.assignedModel}</div>}
      {member.dependsOn?.length > 0 && (
        <p className="mt-1 text-xs text-ink-soft" data-testid="team-links">
          {t(member.blockedBy?.length ? 'chatMessages.teamBlockedBy' : member.synthesis ? 'chatMessages.teamMergeOf' : 'chatMessages.teamAfter', {
            members: (member.blockedBy?.length ? member.blockedBy : member.dependsOn).map(n => '#' + n).join(', '),
          })}
        </p>
      )}
      <WorktreeHandoffNotice handoff={handoff} t={t} />
      {member.steps.length > 0 && (
        <div className="chat-subagent-steps" data-testid="subagent-member-steps">
          {member.steps.slice(-8).map((step, stepIndex) => (
            <SubagentStepChip key={`${step.toolCallId}-${stepIndex}`} step={step} />
          ))}
        </div>
      )}

      {showTeamDetails && (member.result || member.error) && (
        <details className="chat-subagent-lane-output" open={member.synthesis && member.status === 'completed' ? true : undefined}>
          <summary>
            <ChevronDown aria-hidden="true" />
            <span>{member.error ? t('chatMessages.toolError') : t(member.synthesis ? 'chatMessages.teamSynthesis' : 'chatMessages.subagentResult')}</span>
          </summary>
          <pre tabIndex="0">{member.error || member.result}</pre>
        </details>
      )}
    </div>
  )
}

const DELIVERY_REASONS = new Map([
  ['verified_receipt_missing', ['pending_review', 'teamDeliveryMissingEvidence']],
  ['stage_incomplete', ['blocked', 'teamDeliveryIncompleteStage']],
  ['side_effect_outcome_unknown', ['blocked', 'teamCheckFirst']],
  ['cancelled', ['blocked', 'teamDeliveryCancelled']],
])

function readDeliveryAcceptance(result) {
  const value = result?.deliveryAcceptance
  const presentation = DELIVERY_REASONS.get(value?.reason)
  return value?.version === 1 && presentation && presentation[0] === value.status
    ? { status: presentation[0], detail: presentation[1] }
    : null
}

function DeliveryAcceptanceNotice({ acceptance, t }) {
  const status = acceptance?.status || 'unreported'
  const title = status === 'blocked' ? 'teamDeliveryBlocked' : 'teamDeliveryUnverified'
  return (
    <div className="rounded-control bg-warning/10 px-3 py-2 text-xs leading-5 text-warning"
      data-testid="subagent-delivery-acceptance" data-acceptance-status={status}>
      <p className="font-medium">{t('chatMessages.' + title)}</p>
      <p>{t('chatMessages.' + (acceptance?.detail || 'teamDeliveryReceiptUnreported'))}</p>
    </div>
  )
}

const HANDOFF_LABELS = new Map([
  ['retained_patch', 'subagentPatchRetained'],
  ['retained_worktree', 'subagentWorktreeRetained'],
  ['no_changes', 'subagentWorktreeNoChanges'],
  ['unavailable', 'subagentWorktreeUnavailable'],
])

function readWorktreeHandoff(worktree) {
  const delivery = worktree?.delivery
  if (delivery?.applied !== false || !HANDOFF_LABELS.has(delivery.status)) return null
  const base = worktree?.base
  const committedBase = base?.kind === 'committed_head'
  return {
    status: delivery.status,
    committedBase,
    omittedUncommittedChanges: committedBase && base.parentDirty === true,
  }
}

function WorktreeHandoffNotice({ handoff, t }) {
  if (!handoff) return null
  const baseLabel = handoff.omittedUncommittedChanges
    ? 'subagentWorktreeDirtyBase'
    : handoff.committedBase ? 'subagentWorktreeCommittedBase' : null
  return (
    <div className="mt-1 flex flex-wrap gap-x-2 text-xs leading-5 text-ink-soft"
      data-testid="subagent-worktree-handoff" data-handoff-status={handoff.status}>
      <span className="font-medium">{t('chatMessages.' + HANDOFF_LABELS.get(handoff.status))}</span>
      <span>{t('chatMessages.subagentWorktreeNotApplied')}</span>
      {baseLabel && <span>{t('chatMessages.' + baseLabel)}</span>}
    </div>
  )
}

function SubagentLanes({ viz, handoffs, t, showUnknownOutcomeWarning = true }) {
  const [review, setReview] = useState(false)
  const canFilter = viz.attentionCount > 0 && viz.attentionCount < viz.totalCount
  const filtered = canFilter && review
  const active = viz.totalCount - viz.completedCount - viz.attentionCount
  return (
    <div className="chat-subagent-lanes" data-testid="subagent-lanes">
      {viz.totalCount > 1 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-soft">
          <div className="flex min-w-20 flex-1 gap-1" aria-hidden="true">
            {viz.members.map(member => <span key={member.index} data-member-status={member.status} className="team-state-segment" />)}
          </div>
          {active > 0 && <span>{t('chatMessages.teamInProgress', { count: active })}</span>}
          {canFilter && (
            <button type="button" className="rounded-control bg-warning/10 px-2 py-1 font-medium text-warning hover:bg-warning/15"
              onClick={() => setReview(value => !value)} aria-pressed={filtered} data-testid="team-attention-filter">
              {filtered ? t('chatMessages.teamShowAll', { count: viz.totalCount }) : t('chatMessages.teamAttention', { count: viz.attentionCount })}
            </button>
          )}
        </div>
      )}
      {showUnknownOutcomeWarning && viz.members.some(member => member.status === 'needs_verification') && (
        <p className="rounded-control bg-warning/10 px-3 py-2 text-xs leading-5 text-warning" role="status">{t('chatMessages.teamCheckFirst')}</p>
      )}
      {viz.members.map(member => (!filtered || memberNeedsAttention(member)) && (
        <SubagentMemberLane key={member.index} member={member} index={member.index} handoff={handoffs[member.index]} showTeamDetails={viz.totalCount > 1} t={t} />
      ))}
    </div>
  )
}

export default function SubagentCard({ call }) {
  const { t } = useT()
  const args = parseJson(call.arguments)
  const result = parseJson(call.result, null)
  const declaredWorkflow = args?.workflow
  const acceptance = !declaredWorkflow || declaredWorkflow === 'delivery_cycle' ? readDeliveryAcceptance(result) : null
  const deliveryCycle = declaredWorkflow === 'delivery_cycle' || Boolean(acceptance)
  const settled = ['success', 'error', 'cancelled'].includes(call.status)
  const showAcceptance = deliveryCycle && settled
  const handoffs = settled && Array.isArray(result?.runs) ? result.runs.map(run => readWorktreeHandoff(run?.worktree)) : []
  const viz = parseSubagentVisualization({
    args,
    result,
    liveOutput: call.liveOutput,
    callStatus: call.status || 'running',
  })
  const summary = String(
    args.description
    || args.team_name
    || (Array.isArray(args.tasks) ? args.tasks.map((task) => task?.description).filter(Boolean).join(' · ') : '')
    || args.prompt
    || args.subagent_type
    || '',
  ).trim()

  let statusText = t('chatMessages.toolRunning')
  if (call.status === 'success') statusText = t('chatMessages.toolCompleted')
  else if (call.status === 'error') statusText = t('chatMessages.toolFailed')
  else if (call.status === 'cancelled') statusText = t('chatMessages.toolStopped')

  const review = call.status !== 'running' && call.status !== 'cancelled' && viz.attentionCount > 0
  const verify = viz.members.some(member => member.status === 'needs_verification')
  if (review) statusText = t(verify ? 'chatMessages.teamVerify'
    : viz.completedCount ? 'chatMessages.teamPartial' : 'chatMessages.teamReview')
  // An older clipped result may contain raw patch bytes and recovery paths.
  // Display only a typed report, even when the receipt cannot be decoded.
  const report = typeof result?.result === 'string'
    ? result.result
    : result?.runs?.length === 1 && typeof result.runs[0]?.result === 'string' ? result.runs[0].result : null
  const resultValue = call.status === 'error'
    ? (call.error || t('chatMessages.toolUnknownError'))
    : report

  const executionCountAvailable = [result?.runs, result?.team?.members].some(value => Array.isArray(value) && value.length > 0)
    || Boolean(restoreBatchSummary(result?.batchOutcome)) || (!settled && viz.totalCount > 1)
  const counters = { completed: viz.completedCount, total: viz.totalCount }
  const headerKindLabel = deliveryCycle
    ? t(executionCountAvailable ? 'chatMessages.teamExecutionProgress' : 'chatMessages.teamExecution', counters)
    : viz.totalCount > 1 ? t('chatMessages.teamProgress', counters) : t('toolActivity.kindDelegate')
  const showLanes = viz.totalCount > 1 || review
    || viz.totalSteps > 0 || handoffs.some(Boolean)
    || (call.status === 'running' && viz.members.length > 0)

  return (
    <article
      className="chat-tool-step chat-subagent-step"
      data-testid="tool-call-step"
      data-status={call.status || 'running'}
      data-kind="delegate"
      data-execution-mode={viz.isParallel ? 'parallel' : viz.totalCount > 1 ? 'serial' : 'solo'}
      role="listitem"
    >
      <div className="chat-tool-step-body">
        <header className="chat-tool-step-header chat-tool-step-header-compact">
          <span className="chat-subagent-dot" data-member-status={review ? 'attention' : call.status === 'success' ? 'completed' : call.status === 'error' ? 'failed' : call.status === 'cancelled' ? 'cancelled' : 'running'} aria-hidden="true" />
          <span className="chat-tool-label">{headerKindLabel}</span>
          <span className="chat-tool-summary" title={summary}>{summary}</span>
          {viz.totalSteps > 0 && (
            <span className="chat-subagent-meta-pill">
              {t('chatMessages.subagentStepCount', { count: viz.totalSteps })}
            </span>
          )}
          <LiveElapsedBadge active={call.status === 'running'} />
          <span className="chat-tool-status" data-status={review ? 'attention' : call.status || 'running'}>
            {call.status === 'success' && !review ? <span className="sr-only">{statusText}</span> : <span>{statusText}</span>}
          </span>
        </header>

        {showLanes && <SubagentLanes key={call.id} viz={viz} handoffs={handoffs} t={t} showUnknownOutcomeWarning={acceptance?.detail !== 'teamCheckFirst'} />}
        {showAcceptance && <DeliveryAcceptanceNotice acceptance={acceptance} t={t} />}

        <div className="chat-tool-details-row">
          <details className="chat-tool-details">
            <summary><ChevronDown aria-hidden="true" /><span>{t('chatMessages.toolArguments')}</span></summary>
            <pre tabIndex="0">{formatValue(args.prompt ?? args.tasks ?? args, t('chatMessages.toolEmptyValue'))}</pre>
          </details>
          {(call.status === 'error' || (call.status === 'success' && resultValue != null)) && (
            <details className="chat-tool-details">
              <summary><ChevronDown aria-hidden="true" /><span>{call.status === 'error' ? t('chatMessages.toolError') : t('chatMessages.toolResult')}</span></summary>
              <pre tabIndex="0">{formatValue(resultValue, t('chatMessages.toolEmptyResult'))}</pre>
            </details>
          )}
        </div>
      </div>
    </article>
  )
}
