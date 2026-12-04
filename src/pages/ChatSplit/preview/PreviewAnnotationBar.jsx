import { ArrowUp, CornerDownLeft, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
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
  onClose,
  onInsertRevision,
  onSendRevision,
  t,
}) {
  const [location, setLocation] = useState('')
  const [note, setNote] = useState('')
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
  const canSubmit = Boolean(formattedPrompt)

  const handleSend = () => {
    if (!canSubmit || typeof onSendRevision !== 'function') return
    onSendRevision(formattedPrompt)
    setNote('')
    setLocation('')
    onClose?.()
  }

  const handleInsert = () => {
    if (!canSubmit || typeof onInsertRevision !== 'function') return
    onInsertRevision(formattedPrompt)
    setNote('')
    setLocation('')
    onClose?.()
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
      onClose?.()
    }
  }

  return (
    <section
      data-testid="preview-annotation-bar"
      aria-label={t('chatPreview.annotateTitle')}
      className="shrink-0 border-b border-ink/10 bg-paper-2/70 px-3 py-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs font-semibold text-ink">{t('chatPreview.annotateTitle')}</span>
          {filename && (
            <span className="max-w-[200px] truncate rounded bg-ink/[0.06] px-1.5 py-0.5 font-mono text-xs text-ink-soft" title={filePath || filename}>
              {filename}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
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
          onChange={(event) => setLocation(event.target.value)}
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
                onClick={() => setLocation(active ? '' : label)}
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

      <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
        <textarea
          ref={noteInputRef}
          rows={2}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('chatPreview.annotateNotePlaceholder')}
          data-testid="preview-annotation-note"
          className="min-w-0 flex-1 resize-none rounded-md border border-ink/12 bg-paper px-2.5 py-1.5 text-xs leading-relaxed text-ink outline-none placeholder:text-ink-fade focus:border-ink/35"
        />
        <div className="flex shrink-0 items-center justify-end gap-1.5">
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
    </section>
  )
}
