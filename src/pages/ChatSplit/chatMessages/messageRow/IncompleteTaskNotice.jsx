import { buildIncompleteTaskPresentation } from './incompleteTaskPresentation.js'

export default function IncompleteTaskNotice({
  expectsFileReceipt,
  msg,
  retainedCount,
  t,
  verifiedCount,
}) {
  const presentation = buildIncompleteTaskPresentation(msg, t, {
    expectsFileReceipt,
    retainedCount,
    verifiedCount,
  })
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
  )
}
