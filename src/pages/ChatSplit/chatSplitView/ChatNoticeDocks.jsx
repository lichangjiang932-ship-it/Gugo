/**
 * The two chat notice docks that sit above the composer.
 *
 * Extracted so the chat view keeps its size budget: these are self-contained
 * notices with their own copy and actions, and they must stay mutually
 * exclusive — a hand-paused turn offers "continue the same task", while a
 * recoverable failure offers retry/resume.
 */
export default function ChatNoticeDocks({
  continueSameTaskAvailable,
  handleContinueSameTask,
  manualRetryAvailable,
  onDismissResume,
  onResume,
  isGenerating,
  resumeAvailable,
  t,
}) {
  return (
    <>
      {continueSameTaskAvailable && (
        <div className="chat-notice-dock mx-auto w-full min-w-0 max-w-[780px] px-4 pb-1.5 sm:px-6" data-testid="chat-continue-dock">
          <div className="flex flex-wrap items-center gap-2 rounded-control border border-ink/10 border-l-2 border-l-ink/25 bg-paper-2/45 px-3 py-2 text-xs">
            <span className="min-w-0 basis-48 flex-1 leading-relaxed text-ink-soft">{t('chat.serverTurn.pausedByUser')}</span>
            <button type="button" onClick={handleContinueSameTask} className="h-7 px-3 rounded-md bg-accent text-accent-contrast">
              {t('chat.serverTurn.continueSameTask')}
            </button>
          </div>
        </div>
      )}
      {resumeAvailable && !isGenerating && (
        <div className="chat-notice-dock mx-auto w-full min-w-0 max-w-[780px] px-4 pb-1.5 sm:px-6" data-testid="chat-resume-dock">
          <div className="flex flex-wrap items-center gap-2 rounded-control border border-ink/10 border-l-2 border-l-warning/55 bg-paper-2/45 px-3 py-2 text-xs">
            {manualRetryAvailable && (
              <span className="min-w-0 basis-48 flex-1 leading-relaxed text-ink-soft">{t('toast.chatTaskRetryHint')}</span>
            )}
            <button type="button" onClick={onResume} className="h-7 px-3 rounded-md bg-accent text-accent-contrast">
              {t(manualRetryAvailable ? 'toast.chatTaskRetryButton' : 'toast.chatResumeButton')}
            </button>
            <button type="button" onClick={onDismissResume} className="h-7 px-2 text-ink-fade hover:text-ink">
              {t('toast.chatResumeDismiss')}
            </button>
          </div>
        </div>
      )}
    </>
  )
}

export function AgentBudgetNotice({ agentBudget, t }) {
  if (!agentBudget?.summary && !agentBudget?.detail) return null

  return (
    <div className="mx-auto w-full min-w-0 max-w-[780px] shrink-0 px-4 py-1 text-xs text-ink-soft sm:px-6">
      {agentBudget.summary && (
        <div className="overflow-x-auto whitespace-pre font-mono" title={agentBudget.summary}>{agentBudget.summary}</div>
      )}
      {agentBudget.detail && (
        <div className="flex items-start gap-2 py-1">
          <span role="status" className="min-w-0 flex-1 break-words">{agentBudget.detail}</span>
          <button type="button" onClick={agentBudget.dismiss} aria-label={t('common.close')}>×</button>
        </div>
      )}
    </div>
  )
}
