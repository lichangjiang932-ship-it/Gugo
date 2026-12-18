import { REPAIR_STRATEGIES } from '../../../../../shared/repairStrategies.js'
import { Activity, CornerDownRight } from 'lucide-react'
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
    const key = progress.nextAction === 'change_hypothesis' && REPAIR_STRATEGIES.includes(progress.repairStrategy)
      ? `chatMessages.repairStrategy.${progress.repairStrategy}` : NEXT_ACTION_LABELS[progress.nextAction]
    rows.push({ key: 'next', value: t(key) })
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
      value: t(Object.hasOwn(TOOL_PHASE_LABEL_KEYS, progress.phase) ? 'chatMessages.progressCalls' : 'chatMessages.progressSteps',
        { completed: progress.completed, total: progress.total }),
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
    rows.push({ key: 'files', value: t('chatMessages.progressModified', { count: progress.filesChanged }) })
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
  const next = rows.find(row => row.key === 'next')
  // These counts describe observed calls, not percent completion of a goal.
  const measured = Object.hasOwn(TOOL_PHASE_LABEL_KEYS, progress.phase)
    && Number.isSafeInteger(progress.total) && progress.total > 0
    && Number.isSafeInteger(progress.completed) && progress.completed >= 0 && progress.completed <= progress.total
  return (
    <div
      className="my-2 max-w-full rounded-xl border border-ink/[0.07] bg-ink/[0.018] px-3 py-2.5 text-xs text-ink-soft"
      data-testid="task-progress-table"
      role="status"
      aria-label={t('chatMessages.progressLabel')}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 tabular-nums">
        <Activity size={15} aria-hidden="true" className="text-accent-ink" />
        {rows.filter(row => row !== next).map(row => (
          <span key={row.key} data-testid={`task-progress-row-${row.key}`}
            className={row.key === 'phase' ? 'font-medium text-ink' : row.key === 'checks' ? 'text-warning' : ''}>
            {row.value}
          </span>
        ))}
        {measured && (
          <div role="progressbar" aria-label={t('chatMessages.progressCounter')} aria-valuemin={0}
            aria-valuenow={progress.completed} aria-valuemax={progress.total}
            className="ml-auto h-1.5 w-20 overflow-hidden rounded-pill bg-ink/10">
            <div className="h-full rounded-pill bg-accent" style={{ width: `${100 * progress.completed / progress.total}%` }} />
          </div>
        )}
      </div>
      {next && (
        <div data-testid="task-progress-row-next" className="mt-2 flex items-center gap-2 border-t border-ink/[0.07] pt-2 text-ink">
          <CornerDownRight size={14} className="shrink-0 text-accent-ink" aria-hidden="true" />{next.value}
        </div>
      )}
    </div>
  )
}
