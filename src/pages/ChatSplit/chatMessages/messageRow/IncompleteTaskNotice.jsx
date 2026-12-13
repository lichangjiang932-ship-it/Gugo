import { buildIncompleteTaskPresentation } from './incompleteTaskPresentation.js'

function FailureDetails({ presentation, t }) {
  const { missing, nextStep, verificationChecks } = presentation
  return (
    <details className="mt-1 text-xs leading-5 text-ink-soft" data-testid="incomplete-task-details">
      <summary className="cursor-pointer select-none font-medium">{t('chatMessages.incompleteDetails')}</summary>
      <div className="mt-1 space-y-1 break-words border-l-2 border-ink/10 pl-3">
        {verificationChecks.map((check, index) => (
          <div key={`${check.scope}-${index}`}>
            <div className="font-mono">{check.scope}</div>
            {check.diagnostic && <div className="whitespace-pre-wrap">{check.diagnostic}</div>}
          </div>
        ))}
        {missing.length > 0 && <p>{t('chatMessages.incompleteMissingLabel')} {missing.join(' · ')}</p>}
        {nextStep && <p>{t('chatMessages.incompleteNextStepLabel')} {nextStep}</p>}
      </div>
    </details>
  )
}

export default function IncompleteTaskNotice({
  expectsFileReceipt,
  msg,
  summaryShown = false,
  retainedCount,
  t,
  verifiedCount,
}) {
  const presentation = buildIncompleteTaskPresentation(msg, t, {
    expectsFileReceipt,
    retainedCount,
    verifiedCount,
  })
  const hasDetails = presentation.verificationChecks.length > 0 || msg.meta?.serverFailure?.missingRequirements?.length > 0
  const details = hasDetails && !presentation.cancelled && !presentation.concise
    ? <FailureDetails presentation={presentation} t={t} /> : null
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
