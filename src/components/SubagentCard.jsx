import { ChevronDown } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useT } from '../i18n/I18nProvider.jsx'
import { formatSubagentDurationMs, parseSubagentVisualization } from '../lib/subagentProgress.js'

function parseJson(value, fallback = {}) {
  try { return JSON.parse(value || '{}') } catch { return fallback }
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
  if (status === 'completed') return t('chatMessages.toolCompleted')
  if (status === 'failed') return t('chatMessages.toolFailed')
  if (status === 'cancelled') return t('chatMessages.toolStopped')
  if (status === 'pending') return t('chatMessages.subagentPending')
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

function SubagentMemberLane({ member, index, isParallel, t }) {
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
        {isParallel && <span className="chat-subagent-lane-index">#{index + 1}</span>}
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

      {member.steps.length > 0 && (
        <div className="chat-subagent-steps" data-testid="subagent-member-steps">
          {member.steps.slice(-8).map((step, stepIndex) => (
            <SubagentStepChip key={`${step.toolCallId}-${stepIndex}`} step={step} />
          ))}
        </div>
      )}

      {isParallel && (member.result || member.error) && (
        <details className="chat-subagent-lane-output">
          <summary>
            <ChevronDown aria-hidden="true" />
            <span>{member.error ? t('chatMessages.toolError') : t('chatMessages.subagentResult')}</span>
          </summary>
          <pre tabIndex="0">{member.error || member.result}</pre>
        </details>
      )}
    </div>
  )
}

export default function SubagentCard({ call }) {
  const { t } = useT()
  const args = parseJson(call.arguments)
  const result = parseJson(call.result, null)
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

  const resultValue = call.status === 'error'
    ? (call.error || t('chatMessages.toolUnknownError'))
    : (result?.result ?? (Array.isArray(result?.runs) && result.runs.length === 1 ? result.runs[0]?.result : null) ?? call.result)

  const headerKindLabel = viz.isParallel
    ? t('chatMessages.subagentParallelProgress', { completed: viz.completedCount, total: viz.totalCount })
    : t('toolActivity.kindDelegate')
  const showLanes = viz.isParallel
    || viz.totalSteps > 0
    || (call.status === 'running' && viz.members.length > 0)

  return (
    <article
      className="chat-tool-step chat-subagent-step"
      data-testid="tool-call-step"
      data-status={call.status || 'running'}
      data-kind="delegate"
      role="listitem"
    >
      <div className="chat-tool-step-body">
        <header className="chat-tool-step-header chat-tool-step-header-compact">
          <span className="chat-subagent-dot" data-member-status={call.status === 'success' ? 'completed' : call.status === 'error' ? 'failed' : call.status === 'cancelled' ? 'cancelled' : 'running'} aria-hidden="true" />
          <span className="chat-tool-label">{headerKindLabel}</span>
          <span className="chat-tool-summary" title={summary}>{summary}</span>
          {viz.totalSteps > 0 && (
            <span className="chat-subagent-meta-pill">
              {t('chatMessages.subagentStepCount', { count: viz.totalSteps })}
            </span>
          )}
          <LiveElapsedBadge active={call.status === 'running'} />
          <span className="chat-tool-status" data-status={call.status || 'running'}>
            {call.status === 'success' ? <span className="sr-only">{statusText}</span> : <span>{statusText}</span>}
          </span>
        </header>

        {showLanes && (
          <div className="chat-subagent-lanes" data-testid="subagent-lanes">
            {viz.members.map((member, index) => (
              <SubagentMemberLane
                key={`${member.index}-${member.type}`}
                member={member}
                index={index}
                isParallel={viz.isParallel}
                t={t}
              />
            ))}
          </div>
        )}

        <div className="chat-tool-details-row">
          <details className="chat-tool-details">
            <summary><ChevronDown aria-hidden="true" /><span>{t('chatMessages.toolArguments')}</span></summary>
            <pre tabIndex="0">{formatValue(args.prompt ?? args.tasks ?? args, t('chatMessages.toolEmptyValue'))}</pre>
          </details>
          {(call.status === 'success' || call.status === 'error') && (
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
