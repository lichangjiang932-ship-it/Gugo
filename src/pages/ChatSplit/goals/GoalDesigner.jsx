import { useRef, useState } from 'react'
import { ArrowRight, ChevronDown, GitBranch, Plus, Trash2, X } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import { isCompositionEvent } from '../../../lib/compositionEvent.js'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { createGoalPlanApi, rewriteGoalPlanApi } from '../../../lib/goalPlanClient.js'
import { announceGoalPlanChanged } from '../../../lib/goalPlanSignals.js'
import { goalDependencies, goalStages, MAX_GOAL_STEPS } from '../../../../shared/goalSchedule.js'

function initialRows(plan) {
  if (!plan) return [1, 2].map(key => ({ key, title: '', acceptance: [], parents: [] }))
  return plan.steps.map((step, index) => ({
    key: index + 1, title: step.title, acceptance: step.acceptance || [], parents: step.dependsOn || [],
  }))
}

// The editor uses stable local keys. Removing an unrelated step must never
// retarget a dependency when the revision is renumbered on submission.
function projectDraft(rows) {
  const positions = new Map(rows.map((row, i) => [row.key, i + 1]))
  const draft = rows.map(row => ({
    title: row.title.trim(), acceptance: row.acceptance, dependsOn: row.parents.map(key => positions.get(key)),
  }))
  try {
    const links = goalDependencies(draft)
    return draft.map((step, index) => ({ ...step, dependsOn: links[index] }))
  } catch {
    return null
  }
}

function DependencyPreview({ steps, t }) {
  if (!steps || steps.length < 2) return null
  const stages = goalStages(steps)
  return (
    <section aria-label={t('workbench.schedule.route')} className="rounded-xl border border-accent/15 bg-accent/[0.045] p-3">
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-accent-ink">
        <span>{t('workbench.schedule.route')}</span>
        <span>{t('workbench.schedule.stageCount', { count: stages.length })}</span>
      </div>
      <ol className="my-2 flex flex-wrap items-center gap-2" data-testid="goal-stages">
        {stages.map((stage, i) => (
          <li key={i} className="flex min-w-0 items-center gap-2" aria-label={t('workbench.schedule.stage', { number: i + 1 })}>
            {i > 0 && <ArrowRight size={14} className="shrink-0 text-ink-fade" aria-hidden="true" />}
            <div className="flex min-w-0 flex-wrap gap-1 rounded-lg border border-accent/20 bg-paper p-1">
              {stage.map(n => <span key={n} className="rounded-md bg-accent/10 px-2 py-1 font-mono text-xs text-accent-ink"
                title={steps[n - 1].title}>#{n}</span>)}
            </div>
          </li>
        ))}
      </ol>
      <p className="text-xs leading-5 text-ink-soft">{t('workbench.schedule.routeHint')}</p>
    </section>
  )
}

function DraftRow({ row, index, rows, patch, remove, t }) {
  const used = rows.some(other => other.parents.includes(row.key))
  const number = index + 1
  const selected = rows.flatMap((other, i) => row.parents.includes(other.key) ? ['#' + (i + 1)] : [])
  return (
    <div className="rounded-xl border border-ink/10 bg-surface p-3" data-testid="goal-draft-step">
      <div className="flex items-center gap-2">
        <span className="min-w-6 text-center font-mono text-xs text-ink-fade">#{number}</span>
        <input className="input min-w-0 flex-1" value={row.title} maxLength={500} required
          placeholder={t('workbench.schedule.titleHint')} aria-label={t('workbench.schedule.step', { number })}
          onChange={event => patch({ title: event.target.value })} />
        <button type="button" onClick={remove} disabled={used || rows.length === 1 || row.acceptance.length > 0}
          title={t(used ? 'workbench.schedule.removeFirst' : 'workbench.schedule.remove', { number })}
          aria-label={t('workbench.schedule.remove', { number })}
          className="rounded-control p-2 text-ink-soft hover:bg-danger/10 hover:text-danger disabled:opacity-30">
          <Trash2 size={15} aria-hidden="true" />
        </button>
      </div>
      {row.acceptance.length > 0 && <details className="mt-2 text-xs text-ink-soft">
        <summary className="cursor-pointer">{t('workbench.schedule.unchanged')}</summary>
        <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{JSON.stringify(row.acceptance, null, 2)}</pre>
      </details>}
      {rows.length > 1 && (
        <details className="mt-2 text-xs">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-ink-soft">
            <GitBranch size={14} aria-hidden="true" />{t('workbench.schedule.prerequisites')}
            <span className="ml-auto min-w-0 truncate font-medium text-accent-ink">
              {selected.join(', ') || t('workbench.schedule.independent')}
            </span>
            <ChevronDown size={14} aria-hidden="true" />
          </summary>
          <div className="mt-2 max-h-44 space-y-1 overflow-y-auto border-t border-ink/10 pt-2">
            {rows.map((option, i) => option.key !== row.key && (
              <label key={option.key} className="flex cursor-pointer items-start gap-2 rounded-control px-2 py-1.5 hover:bg-ink/5">
                <input type="checkbox" className="mt-0.5 accent-accent" checked={row.parents.includes(option.key)}
                  onChange={event => patch({ parents: event.target.checked
                    ? [...row.parents, option.key] : row.parents.filter(id => id !== option.key) })} />
                <span className="[overflow-wrap:anywhere]">#{i + 1} {option.title || t('workbench.schedule.step', { number: i + 1 })}</span>
              </label>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}

function Editor({ plan, sessionId, onClose, onSaved, t }) {
  const [original] = useState(plan)
  const [objective, setObjective] = useState(original?.objective || '')
  const [rows, setRows] = useState(() => initialRows(original))
  const nextKey = useRef(rows.length + 1)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const steps = projectDraft(rows)
  const stale = original?.id !== plan?.id || original?.version !== plan?.version
  const canSubmit = !busy && !stale && objective.trim() && steps?.every(step => step.title)
  const submit = async event => {
    event.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setError('')
    try {
      const input = { objective: objective.trim(), steps, requireApproval: true }
      const response = original
        ? await rewriteGoalPlanApi({ ...input, planId: original.id, expectedVersion: original.version })
        : await createGoalPlanApi({ ...input, sessionId })
      announceGoalPlanChanged({ sessionId, planId: response?.plan?.id })
      onSaved?.()
      onClose()
    } catch (failure) {
      setError(failure?.currentVersion != null ? t('workbench.schedule.loadLatest') : failure.message || t('workbench.planLoadFailed'))
      setBusy(false)
    }
  }
  return (
    <Modal onClose={() => { if (!busy) onClose() }} closeOnBackdrop={false} ariaLabelledby="goal-designer-title"
      testId="goal-designer" className="max-w-[600px] overflow-hidden">
      <form className="flex max-h-[88dvh] flex-col" onSubmit={submit}
        onKeyDown={event => {
          if (event.key !== 'Escape' || isCompositionEvent(event)) return
          event.preventDefault()
          event.stopPropagation()
          if (!busy) onClose()
        }}>
        <header className="flex items-center gap-2.5 border-b border-ink/10 px-5 py-4">
          <GitBranch className="text-accent-ink" size={18} aria-hidden="true" />
          <h2 id="goal-designer-title" className="flex-1 font-semibold">{t(original ? 'workbench.schedule.revise' : 'workbench.schedule.create')}</h2>
          <button type="button" disabled={busy} className="rounded-control p-2 hover:bg-ink/5" onClick={onClose}
            aria-label={t('workbench.schedule.close')}><X size={16} aria-hidden="true" /></button>
        </header>
        <div className="space-y-3 overflow-auto px-5 py-4">
          <p className="text-xs leading-5 text-ink-soft">{t(original ? 'workbench.schedule.reviseHint' : 'workbench.schedule.newHint')}</p>
          <label className="block text-ui font-medium">{t('workbench.schedule.objective')}
            <textarea rows={2} disabled={busy} maxLength={8000} className="input mt-1.5 block resize-y py-2 font-normal"
              value={objective} required onChange={event => setObjective(event.target.value)}
              placeholder={t('workbench.schedule.objectiveHint')} />
          </label>
          <DependencyPreview steps={steps} t={t} />
          <fieldset className="min-w-0 space-y-2.5" disabled={busy}>
            {rows.map((row, index) => <DraftRow key={row.key} row={row} rows={rows} index={index} t={t}
              patch={delta => setRows(rows.map(item => item.key === row.key ? { ...item, ...delta } : item))}
              remove={() => setRows(rows.filter(item => item.key !== row.key))} />)}
            <button type="button" className="btn-ghost w-full gap-1.5" disabled={rows.length >= MAX_GOAL_STEPS}
              onClick={() => setRows([...rows, { key: nextKey.current++, title: '', acceptance: [], parents: [] }])}>
              <Plus size={15} aria-hidden="true" />{t('workbench.schedule.add')}
            </button>
          </fieldset>
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-ink/10 px-5 py-4">
          <div className="min-w-40 flex-1 text-xs leading-5">
            {(!steps || stale || error) ? <p role="alert" className="text-danger">{stale ? t('workbench.schedule.loadLatest')
              : !steps ? t('workbench.schedule.cycle') : error}</p>
              : <p className="text-ink-soft">{t('workbench.schedule.criteriaHint')}</p>}
          </div>
          <button className="btn-primary" type="submit" data-testid="goal-submit" disabled={!canSubmit}>
            {t(busy ? 'workbench.schedule.saving' : 'workbench.schedule.confirm')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

export default function GoalDesigner({ sessionId, plan, onSaved, disabled = false }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const original = ['approved', 'awaiting_approval'].includes(plan?.status) ? plan : null
  if (!sessionId) return null
  return (
    <>
      <button type="button" disabled={disabled} data-testid="goal-designer-open" onClick={() => setOpen(true)}
        className="inline-flex min-h-8 items-center gap-1.5 rounded-control px-2 text-xs font-medium text-accent-ink hover:bg-accent/10 disabled:opacity-40">
        <GitBranch size={14} aria-hidden="true" />{t(original ? 'workbench.schedule.revise' : 'workbench.schedule.create')}
      </button>
      {open && <Editor key={sessionId} plan={original} sessionId={sessionId} onClose={() => setOpen(false)} onSaved={onSaved} t={t} />}
    </>
  )
}
