import { useEffect, useState } from 'react'
import { isRoutingGroup } from '../../../../lib/modelRoutingGroup.js'
import { Copy } from 'lucide-react'
import { copyTextToClipboard } from '../../../../lib/clipboard.js'
import { buildIncompleteTaskPresentation } from './incompleteTaskPresentation.js'

let runtimeCheck
function ReasoningStatus({ presentation, t }) {
  const [outdated, setOutdated] = useState(false)
  useEffect(() => {
    if (presentation.reasoningDetail) return
    let active = true
    // Check the active server, not the age of a historical failure.
    if (!runtimeCheck || Date.now() - runtimeCheck.time > 15000) {
      const promise = fetch('/api/health', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(3000) })
        .then(response => response.ok ? response.json() : null)
        .then(health => health?.ok === true && Boolean(health.capabilities) && !(health.capabilities.reasoningRecovery >= 2 && health.capabilities.progressRecovery >= 1))
        .catch(() => false)
      runtimeCheck = { promise, time: Date.now() }
    }
    runtimeCheck.promise.then(value => { if (active) setOutdated(value) })
    return () => { active = false }
  }, [presentation.reasoningDetail])
  return <div className="mt-1 space-y-1 text-xs leading-5 text-ink-soft" data-testid="reasoning-status">
    {outdated && !presentation.reasoningDetail && <p className="text-warning" role="status">{t('chatMessages.reasoningStaleRuntime')}</p>}
    {presentation.reasoningDetail
      ? <p className="whitespace-pre-wrap break-words">{presentation.reasoningDetail}</p>
      : presentation.missing.slice(1).filter(text => text !== presentation.reason).map(text => <p key={text}>{text}</p>)}
    {presentation.missing.length <= 1 && <p>{t('chatMessages.incompleteRequirementBoundedModelResponse')}</p>}
  </div>
}

function FailureDetails({ presentation, showReason, t }) {
  const { missing, nextStep, verificationChecks } = presentation
  const [result, setResult] = useState('')
  async function copyReport() {
    const lines = [
      presentation.reason,
      ...verificationChecks.flatMap(check => [check.scope, check.diagnostic]),
      missing.length && `${t('chatMessages.incompleteMissingLabel')} ${missing.join(' · ')}`,
      nextStep && `${t('chatMessages.incompleteNextStepLabel')} ${nextStep}`,
    ]
    try {
      await copyTextToClipboard(lines.filter(Boolean).join('\n'))
      setResult('chatMessages.copied')
    } catch {
      setResult('chatMessages.copyFailed')
    }
  }
  return (
    <details className="mt-2 text-xs leading-5 text-ink-soft" data-testid="incomplete-task-details">
      <summary className="cursor-pointer select-none font-medium">
        {t('chatMessages.incompleteDetails')}
        {verificationChecks.length > 0 && <span className="ml-2 text-warning">{t('chatMessages.diagnosticCount', { count: verificationChecks.length })}</span>}
      </summary>
      <div className="mt-2 space-y-2 break-words rounded-xl border border-ink/10 bg-ink/[0.02] p-3">
        {showReason && <p>{t('chatMessages.incompleteReasonLabel')} {presentation.reason}</p>}
        {verificationChecks.map((check, index) => (
          <div key={index} className="border-l-2 border-warning/60 pl-2 [overflow-wrap:anywhere]">
            <div className="font-mono font-medium text-ink">{check.scope}</div>
            {check.diagnostic && <div className="whitespace-pre-wrap">{check.diagnostic}</div>}
          </div>
        ))}
        {missing.length > 0 && <p>{t('chatMessages.incompleteMissingLabel')} {missing.join(' · ')}</p>}
        {nextStep && <p><strong className="font-medium text-ink">{t('chatMessages.incompleteNextStepLabel')}</strong> {nextStep}</p>}
        <button type="button" className="inline-flex items-center gap-1.5 rounded-control py-1 text-accent-ink hover:underline"
          onClick={copyReport}><Copy aria-hidden="true" size={13} />{t('chatMessages.copyDiagnostics')}</button>
        <span className="ml-2" role="status">{result && t(result)}</span>
      </div>
    </details>
  )
}

export default function IncompleteTaskNotice({
  expectsFileReceipt,
  msg,
  summaryShown = false,
  showReasonInDetails = false,
  retainedCount,
  t,
  verifiedCount,
}) {
  const presentation = buildIncompleteTaskPresentation(msg, t, {
    expectsFileReceipt,
    retainedCount,
    verifiedCount,
  })
  const hasDetails = presentation.hasDiagnostic || presentation.verificationChecks.length > 0 || msg.meta?.serverFailure?.missingRequirements?.length > 0
    || ['TASK_VERIFICATION_REPAIR_PENDING', 'TASK_VERIFICATION_REPAIR_EXHAUSTED', 'POST_MUTATION_VERIFICATION_MISSING'].includes(presentation.code)
  const details = hasDetails && !presentation.cancelled && !presentation.concise
    ? <FailureDetails presentation={presentation} showReason={showReasonInDetails} t={t} /> : null
  if (!presentation.cancelled && presentation.code === 'REASONING_RUNAWAY') {
    return <>
      {!summaryShown && <p className="mt-2 text-sm leading-5 text-danger" data-testid="incomplete-task-notice" role="alert">{presentation.reason}</p>}
      <ReasoningStatus presentation={presentation} t={t} />
      {isRoutingGroup(msg.meta?.modelName) && <p className="mt-1 text-xs text-ink-soft">{t('chatMessages.routeHint')}</p>}
    </>
  }
  if (summaryShown) return details
  if (presentation.cancelled) {
    return (
      <p
        className="mt-2 flex flex-wrap items-baseline gap-x-1.5 text-xs leading-5 text-ink-fade"
        data-testid="incomplete-task-notice"
        role="status"
      >
        <span className="font-medium text-ink-soft" data-testid="reply-completion-state">
          {t(presentation.titleKey)}
        </span>
        <span aria-hidden="true">·</span>
        <span data-testid="incomplete-task-reason">{presentation.reason}</span>
      </p>
    )
  }
  if (presentation.concise) {
    return (
      <p className="mt-2 text-sm leading-5 text-danger" data-testid="incomplete-task-notice" role="alert">
        {presentation.reason}
      </p>
    )
  }
  return (
    <>
      <p
        className="mt-2 flex flex-wrap items-baseline gap-x-1.5 text-sm leading-5 text-danger"
        data-testid="incomplete-task-notice"
        role="alert"
      >
        <span className="font-medium" data-testid="reply-completion-state">
          {t(presentation.titleKey)}
        </span>
        <span aria-hidden="true">·</span>
        <span data-testid="incomplete-task-reason">{presentation.reason}</span>
      </p>
      {details}
    </>
  )
}
