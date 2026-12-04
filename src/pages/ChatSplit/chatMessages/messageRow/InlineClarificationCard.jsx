import { useState } from 'react'
import { HelpCircle, Send } from 'lucide-react'

function normalizeOptionLabel(option) {
  if (typeof option === 'string') return option.trim()
  if (option && typeof option === 'object' && typeof option.label === 'string') {
    const label = option.label.trim()
    const desc = typeof option.description === 'string' ? option.description.trim() : ''
    return desc ? `${label} — ${desc}` : label
  }
  return ''
}

export default function InlineClarificationCard({ msg, sessionId, onAnswer, t }) {
  const [customReply, setCustomReply] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const clarification = msg?.meta?.serverClarification || {}
  const why = String(clarification.why || '').trim()
  const options = (Array.isArray(clarification.options) ? clarification.options : [])
    .map(normalizeOptionLabel)
    .filter(Boolean)

  if (typeof onAnswer !== 'function') return null

  const submitAnswer = async (value) => {
    const answer = String(value || '').trim()
    if (!answer || submitting) return
    setSubmitting(true)
    try {
      await onAnswer({ message: msg, sessionId, response: answer })
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmit = (event) => {
    event.preventDefault()
    void submitAnswer(customReply)
  }

  return (
    <div
      data-testid="clarification-request-card"
      className="mt-3 rounded-card border border-accent/25 bg-surface/95 p-3.5 shadow-sm"
    >
      <div className="flex items-start gap-2">
        <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="text-xs font-medium text-ink">{t('taskSteering.waitingTitle')}</div>
          {why && <p className="text-xs leading-relaxed text-ink-soft">{why}</p>}
          {options.length > 0 && (
            <div className="space-y-1.5 pt-0.5">
              <div className="text-xs text-ink-fade">{t('taskSteering.clarificationOptionsHint')}</div>
              <div className="flex flex-wrap gap-2" data-testid="clarification-options">
                {options.map((option) => (
                  <button
                    key={option}
                    type="button"
                    disabled={submitting}
                    data-testid="clarification-option"
                    onClick={() => { void submitAnswer(option) }}
                    className="rounded-control border border-ink/15 bg-paper px-3 py-1.5 text-left text-xs font-medium text-ink transition-colors hover:border-accent/50 hover:bg-accent/5 hover:text-accent-ink disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>
          )}
          <form onSubmit={handleSubmit} className="flex items-center gap-2 pt-1">
            <input
              type="text"
              value={customReply}
              disabled={submitting}
              onChange={(event) => setCustomReply(event.target.value)}
              placeholder={t('taskSteering.clarificationPlaceholder')}
              data-testid="clarification-custom-input"
              className="min-w-0 flex-1 rounded-control border border-ink/15 bg-paper px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-fade focus:border-accent/50 focus:outline-none disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={submitting || !customReply.trim()}
              data-testid="clarification-submit"
              className="inline-flex shrink-0 items-center gap-1 rounded-control bg-accent px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Send className="h-3 w-3" aria-hidden="true" />
              {submitting ? t('taskSteering.clarificationSending') : t('taskSteering.clarificationSubmit')}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}
