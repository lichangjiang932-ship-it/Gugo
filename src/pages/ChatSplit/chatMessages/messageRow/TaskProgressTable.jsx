import { useT } from '../../../../i18n/I18nProvider.jsx'
import { hasStructuredProgress, TOOL_PHASE_LABEL_KEYS } from './taskProgressPresentation.js'

const PHASE_LABEL_KEYS = {
  ...TOOL_PHASE_LABEL_KEYS,
  verify: 'chatMessages.progressPhaseVerify',
  editing: 'chatMessages.progressPhaseEditing',
}

const NEXT_ACTION_LABELS = {
  diagnose_failure: 'chatMessages.progressDiagnoseFailure',
  change_hypothesis: 'chatMessages.progressChangeHypothesis',
  rerun_check: 'chatMessages.progressRerunCheck',
  restore_check_environment: 'chatMessages.progressRestoreCheck',
  restore_verification_coverage: 'chatMessages.progressRestoreCoverage',
  replan_blocked_goal: 'chatMessages.progressReplan',
  change_search_strategy: 'chatMessages.progressChangeSearch',
}

function finite(value) {
  return Number.isFinite(value)
}

function formatPhaseLabel(phase, t) {
  const normalized = String(phase || '').trim().toLowerCase()
  return Object.hasOwn(PHASE_LABEL_KEYS, normalized) ? t(PHASE_LABEL_KEYS[normalized]) : String(phase)
}

function buildRows(progress, t) {
  const rows = []
  if (progress.phase) {
    rows.push({ key: 'phase', value: formatPhaseLabel(progress.phase, t) })
  }
  if (Object.hasOwn(NEXT_ACTION_LABELS, progress.nextAction)) {
    rows.push({ key: 'next', value: t(NEXT_ACTION_LABELS[progress.nextAction]) })
  }
  if (finite(progress.openSteps) && progress.openSteps > 0) {
    rows.push({ key: 'open', value: t('chatMessages.progressRemaining', { count: progress.openSteps }) })
  }
  if (finite(progress.pendingChecks) && progress.pendingChecks > 0) {
    rows.push({ key: 'checks', value: t('chatMessages.progressPendingChecks', { count: progress.pendingChecks }) })
  }
  const hasCompleted = finite(progress.completed)
  const hasTotal = finite(progress.total)
  if (hasCompleted && hasTotal && progress.total > 0) {
    rows.push({
      key: 'steps',
      value: t('chatMessages.progressSteps', { completed: progress.completed, total: progress.total }),
    })
  } else if (hasCompleted) {
    rows.push({ key: 'completed', value: t('chatMessages.progressCompleted', { completed: progress.completed }) })
  } else if (hasTotal) {
    rows.push({ key: 'total', value: t('chatMessages.progressTotal', { total: progress.total }) })
  }
  if (finite(progress.iteration) && progress.iteration > 0) {
    rows.push({ key: 'iteration', value: t('chatMessages.progressIteration', { iteration: progress.iteration }) })
  }
  if (finite(progress.filesChanged) && progress.filesChanged > 0) {
    rows.push({ key: 'files', value: t('chatMessages.progressFiles', { count: progress.filesChanged }) })
  }
  if (
    (finite(progress.additions) && progress.additions > 0)
    || (finite(progress.deletions) && progress.deletions > 0)
  ) {
    rows.push({
      key: 'changes',
      value: t('chatMessages.progressChanges', {
        additions: progress.additions ?? 0,
        deletions: progress.deletions ?? 0,
      }),
    })
  }
  return rows
}

export default function TaskProgressTable({ progress }) {
  const { t } = useT()
  if (!hasStructuredProgress(progress)) return null
  const rows = buildRows(progress, t)
  if (!rows.length) return null
  return (
    <div
      className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 px-0.5 text-xs text-ink-fade"
      data-testid="task-progress-table"
      role="status"
      aria-label={t('chatMessages.progressLabel')}
    >
      <span className="chat-subagent-dot" data-member-status="running" aria-hidden="true" />
      {rows.map((row, index) => (
        <span key={row.key} className="inline-flex items-center gap-2">
          {index > 0 && <span className="opacity-40" aria-hidden="true">·</span>}
          <span
            data-testid={`task-progress-row-${row.key}`}
            className="tabular-nums"
          >
            {row.value}
          </span>
        </span>
      ))}
    </div>
  )
}
