import { useState } from 'react'
import { Check, Circle, RefreshCw, SkipForward, X } from 'lucide-react'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { setGoalStepStatusApi } from '../../../lib/goalPlanClient.js'
import { StepRequirements } from './GoalFlow.jsx'

const STEP_ICON = { done: Check, in_progress: RefreshCw, blocked: X, skipped: X, pending: Circle }
const STEP_LABEL_KEY = {
  pending: 'statusPending',
  in_progress: 'statusInProgress',
  done: 'statusDone',
  blocked: 'statusBlocked',
  skipped: 'statusSkipped',
}

export default function GoalStepControls({ entry, plan, editable, copy, run }) {
  const { t } = useT()
  const [block, setBlock] = useState(null)
  const { step, waitingFor, canReopen, canSkip, number } = entry
  const Icon = STEP_ICON[step.status] || Circle
  const verified = step.evidenceVerified === true
  const start = step.status === 'done' ? copy.reopen : copy.start
  const send = (status, blockedReason) => run(async () => {
    await setGoalStepStatusApi({
      planId: plan.id, stepId: step.id, status, blockedReason, expectedVersion: plan.version,
    })
    setBlock(null)
  })
  const canStart = step.status !== 'in_progress' && !waitingFor.length && (step.status !== 'done' || canReopen)
  const optional = !(step.acceptance || []).some(item => item && typeof item === 'object')
  const actionClass = 'flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-ink-fade hover:bg-ink/5 hover:text-ink disabled:opacity-35'
  return (
    <div key={step.id} data-testid={`slash-goals-step-${step.ordinal}`} className="rounded-card px-2 py-1.5 hover:bg-ink/[0.035]">
      <div className="flex items-start gap-2">
        <Icon className={`mt-1 h-4 w-4 shrink-0 ${verified ? 'text-success' : 'text-ink-fade'}`} strokeWidth={1.8} />
        <div className="min-w-0 flex-1 text-xs leading-6 [overflow-wrap:anywhere]">
          <span className={step.status === 'done' ? 'text-ink-soft' : 'text-ink'} title={verified ? copy.verified : undefined}>{number}. {step.title}</span>
          <StepRequirements entry={entry} t={t} showAcceptance />
        </div>
        <span className="text-xs leading-6 text-ink-soft">{waitingFor.length && step.status === 'pending' ? t('workbench.schedule.waitingLabel') : copy[STEP_LABEL_KEY[step.status]] || step.status}</span>
        {editable && canStart && <button type="button" onClick={() => send('in_progress')} title={start} aria-label={start} className={actionClass}><RefreshCw size={14} /></button>}
        {editable && ['pending', 'in_progress'].includes(step.status) && (
          <button type="button" onClick={() => setBlock({ id: step.id, reason: '' })} title={copy.block} aria-label={copy.block} className={actionClass}><X size={14} /></button>
        )}
        {editable && canSkip && optional && !['skipped', 'done'].includes(step.status) && (
          <button type="button" onClick={() => send('skipped')} title={copy.skip} aria-label={copy.skip} className={actionClass}><SkipForward size={14} /></button>
        )}
      </div>
      {editable && block?.id === step.id && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input className="input min-w-32 flex-1" maxLength={360} value={block.reason}
            aria-label={t('workbench.schedule.reason')} placeholder={t('workbench.schedule.reasonHint')}
            onChange={event => setBlock({ id: step.id, reason: event.target.value })} />
          <button type="button" className="btn-ghost" onClick={() => setBlock(null)}>{t('workbench.schedule.cancel')}</button>
          <button type="button" className="btn-primary" onClick={() => send('blocked', block.reason)}>{t('workbench.schedule.block')}</button>
        </div>
      )}
    </div>
  )
}
