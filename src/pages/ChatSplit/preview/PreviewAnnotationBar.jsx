import { ArrowUp, CornerDownLeft, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { buildPreviewRevisionPrompt } from '../../../lib/documentPresets.js'

const QUICK_LOCATION_KEYS = [
  'chatPreview.annotateChipPage1',
  'chatPreview.annotateChipPage2',
  'chatPreview.annotateChipTable',
  'chatPreview.annotateChipLayout',
]

export default function PreviewAnnotationBar({
  filePath = '',
  filename = '',
  isGenerating = false,
  draft,
  updateDraft,
  onInsertRevision,
  onSendRevision,
  t,
}) {
  const { location = '', note = '', request, failed } = draft
  const sending = Boolean(request)
  const pendingRef = useRef(false)
  const noteInputRef = useRef(null)

  useEffect(() => {
    noteInputRef.current?.focus({ preventScroll: true })
  }, [filePath, filename])

  const formattedPrompt = buildPreviewRevisionPrompt({
    filePath,
    filename,
    location,
    note,
    t,
  })
  const canSubmit = Boolean(formattedPrompt) && !sending

  const dismiss = () => {
    const pane = noteInputRef.current?.closest('.chat-preview-pane')
    updateDraft({ open: false })
    pane?.querySelector('[data-testid="preview-annotate-toggle"]')?.focus({ preventScroll: true })
  }

  const handleSend = async () => {
    if (!canSubmit || pendingRef.current || isGenerating || typeof onSendRevision !== 'function') return
    pendingRef.current = true
    const token = Symbol()
    updateDraft({ request: token, failed: false })
    let accepted = false
    try {
      accepted = await onSendRevision(formattedPrompt) === true
    } catch {
      // The send flow could not confirm acceptance. Retain the draft for review.
    } finally {
      pendingRef.current = false
      updateDraft(accepted ? null : { request: null, failed: true }, token)
    }
  }

  const handleInsert = () => {
    if (!canSubmit || pendingRef.current || typeof onInsertRevision !== 'function') return
    if (onInsertRevision(formattedPrompt) !== false) updateDraft(null)
  }

  const handleKeyDown = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent?.isComposing) {
      event.preventDefault()
      if (typeof onSendRevision === 'function' && !isGenerating) handleSend()
      else if (typeof onInsertRevision === 'function') handleInsert()
      return
    }
    if (event.key === 'Escape' && !event.nativeEvent?.isComposing) {
      event.preventDefault()
      dismiss()
    }
  }

  return (
    <section
      data-testid="preview-annotation-bar"
      onKeyDown={handleKeyDown}
      aria-busy={sending}
      aria-label={t('chatPreview.annotateTitle')}
      className="min-h-0 max-h-[55%] shrink-0 overflow-y-auto border-b border-ink/10 bg-paper-2/50 px-3 py-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-xs font-semibold text-ink">{t('chatPreview.annotateTitle')}</span>
          {filename && (
            <span className="min-w-0 truncate text-xs text-ink-fade" title={filePath || filename}>
              {filename}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t('chatPreview.dismissMessage')}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-fade hover:bg-ink/[0.06] hover:text-ink"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <input
          type="text"
          value={location}
          readOnly={sending}
          onChange={(event) => updateDraft({ location: event.target.value, failed: false })}
          placeholder={t('chatPreview.annotateLocationPlaceholder')}
          aria-label={t('chatPreview.annotateLocationLabel')}
          data-testid="preview-annotation-location"
          className="min-w-[160px] flex-1 rounded-md border border-ink/12 bg-paper px-2.5 py-1 text-xs text-ink outline-none placeholder:text-ink-fade focus:border-ink/35"
        />
        <div className="flex flex-wrap items-center gap-1">
          {QUICK_LOCATION_KEYS.map((key) => {
            const label = t(key)
            const active = location === label
            return (
              <button
                key={key}
                type="button"
                disabled={sending}
                aria-pressed={active}
                onClick={() => updateDraft({ location: active ? '' : label, failed: false })}
                className={`rounded-full border px-2 py-0.5 text-xs transition-colors ${
                  active
                    ? 'border-ink/30 bg-ink text-paper'
                    : 'border-ink/12 bg-paper text-ink-soft hover:border-ink/25 hover:text-ink'
                }`}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-end gap-2">
        <textarea
          ref={noteInputRef}
          rows={2}
          value={note}
          readOnly={sending}
          onChange={(event) => updateDraft({ note: event.target.value, failed: false })}
          placeholder={t('chatPreview.annotateNotePlaceholder')}
          data-testid="preview-annotation-note"
          aria-label={t('chatPreview.annotateTitle')}
          className="min-w-0 flex-[1_1_22rem] resize-none rounded-lg border border-ink/10 bg-paper px-3 py-2 text-[0.8125rem] leading-relaxed text-ink outline-none placeholder:text-ink-fade focus:border-accent/40 focus:ring-2 focus:ring-accent/10"
        />
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
          {typeof onInsertRevision === 'function' && (
            <button
              type="button"
              disabled={!canSubmit}
              data-testid="preview-annotation-insert"
              onClick={handleInsert}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-ink/12 bg-paper px-2.5 text-xs font-medium text-ink-soft transition-colors hover:bg-paper-2 hover:text-ink disabled:opacity-40"
            >
              <CornerDownLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('chatPreview.annotateInsert')}</span>
            </button>
          )}
          {typeof onSendRevision === 'function' && (
            <button
              type="button"
              disabled={!canSubmit || isGenerating}
              data-testid="preview-annotation-send"
              onClick={handleSend}
              className="inline-flex h-8 items-center gap-1 rounded-md bg-ink px-3 text-xs font-medium text-paper transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('chatPreview.annotateSend')}</span>
            </button>
          )}
        </div>
      </div>
      {failed && <p role="alert" className="mt-2 text-xs text-danger">{t('chatPreview.annotateUnconfirmed')}</p>}
    </section>
  )
}
