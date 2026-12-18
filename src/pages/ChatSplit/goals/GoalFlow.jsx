import { ArrowRight, Ban, GitBranch, LockKeyhole } from 'lucide-react'

const references = numbers => numbers.map(number => '#' + number).join(', ')

export function GoalFlowSummary({ flow, status, t }) {
  if (!flow) return <p className="text-xs text-danger" role="alert">{t('workbench.schedule.invalid')}</p>
  if (status !== 'approved' && status !== 'awaiting_approval') return null
  const { next, waiting, blocked, ready } = flow
  if (status === 'awaiting_approval') {
    return <p className="my-2 flex items-center gap-1.5 text-xs text-ink-soft">
      <LockKeyhole size={13} aria-hidden="true" />{t('workbench.schedule.review')}
    </p>
  }
  return (
    <div data-testid="goal-route" className="my-2.5 space-y-1.5 rounded-xl border border-ink/10 bg-ink/[0.02] p-2.5 text-xs leading-5">
      <div className="flex flex-wrap gap-x-2.5 gap-y-1 tabular-nums">
        <span className="text-accent-ink">{t('workbench.schedule.ready', { count: ready.length })}</span>
        {waiting.length > 0 && <span className="text-ink-soft">{t('workbench.schedule.waitCount', { count: waiting.length })}</span>}
        {blocked.length > 0 && <span className="text-warning">{t('workbench.schedule.blockCount', { count: blocked.length })}</span>}
      </div>
      {next && (
        <div className="border-t border-ink/10 pt-1.5">
          <p className="flex items-center gap-1 text-ink-soft">
            <ArrowRight size={13} aria-hidden="true" />
            {t(next.step.status === 'in_progress' ? 'workbench.schedule.active' : 'workbench.schedule.next')}
          </p>
          <p className="font-medium text-ink [overflow-wrap:anywhere]" data-testid="goal-next-step">#{next.number} {next.step.title}</p>
          {next.unlocks > 0 && <span className="text-accent-ink">{t('workbench.schedule.unlock', { count: next.unlocks })}</span>}
        </div>
      )}
      {flow.stalled && <p role="status" className="text-warning" data-testid="goal-stalled">{t('workbench.schedule.stalled')}</p>}
    </div>
  )
}

export function StepRequirements({ entry, t, showAcceptance = false }) {
  if (!entry) return null
  const { step, dependsOn, waitingFor } = entry
  const waiting = waitingFor.length && !['skipped', 'done'].includes(step.status)
  return (
    <>
      {dependsOn.length > 0 && (
        <span className="mt-0.5 flex items-start gap-1 font-normal text-ink-soft" data-testid="goal-dependencies">
          <GitBranch className="mt-1 shrink-0" size={12} aria-hidden="true" />
          <span className="[overflow-wrap:anywhere]">{t(waiting ? 'workbench.schedule.waiting' : 'workbench.schedule.after',
            { numbers: references(waiting ? waitingFor : dependsOn) })}</span>
        </span>
      )}
      {step.status === 'blocked' && step.blockedReason && (
        <span className="mt-1 flex items-start gap-1 font-normal text-warning [overflow-wrap:anywhere]">
          <Ban size={12} className="mt-1 shrink-0" aria-hidden="true" />
          {t('workbench.schedule.blockedBy', { reason: step.blockedReason })}
        </span>
      )}
      {showAcceptance && step.acceptance?.length > 0 && (
        <details className="mt-1 text-xs font-normal text-ink-soft">
          <summary className="cursor-pointer">{t('workbench.schedule.approveCriteria')} ({step.acceptance.length})</summary>
          {step.acceptance.map((item, index) => (
            <div key={index} className="whitespace-pre-wrap font-mono [overflow-wrap:anywhere]">
              {typeof item === 'string' ? item : JSON.stringify(item, null, 2)}
            </div>
          ))}
        </details>
      )}
    </>
  )
}
