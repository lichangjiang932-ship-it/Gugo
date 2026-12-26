import RequestChangesIcon from './RequestChangesIcon.jsx'
import { ArrowUp, Check, CornerDownLeft, Ellipsis, Mic, Square, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useAppContext } from '../../../store/AppContext.jsx'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { getSpeechRecognitionConstructor, mergeSpeechTranscript, readSpeechRecognitionEvent, resolveSpeechRecognitionLanguage } from '../../../lib/voiceRecognition.js'
import PreviewSelection from './PreviewSelection.jsx'
import { revisionPrompt, useReviewComments } from './reviewComments.js'

const QUICK_LOCATION_KEYS = [
  'chatPreview.annotateChipPage1',
  'chatPreview.annotateChipPage2',
  'chatPreview.annotateChipTable',
  'chatPreview.annotateChipLayout',
]

function CommentVoice({ note, onResult, t }) {
  const app = useAppContext({ optional: true })
  const { lang } = useT()
  const enabled = app?.state.permissions?.some(permission => permission.id === 'mic' && permission.enabled)
  const Recognition = getSpeechRecognitionConstructor(globalThis.window)
  const active = useRef(null)
  const [listening, setListening] = useState(false)
  const [error, setError] = useState('')
  const latestNote = useRef(note)

  const cancel = () => {
    const previous = active.current
    active.current = null
    previous?.abort?.()
  }
  useEffect(() => () => cancel(), [enabled])
  useEffect(() => {
    latestNote.current = note
  }, [note])

  const toggle = () => {
    if (active.current) {
      active.current.stop()
      return
    }
    setError('')
    try {
      const recognition = new Recognition()
      active.current = recognition
      recognition.lang = resolveSpeechRecognitionLanguage(lang)
      recognition.onresult = event => {
        if (active.current !== recognition) return
        const { transcript } = readSpeechRecognitionEvent(event)
        if (transcript) onResult(mergeSpeechTranscript(latestNote.current, transcript))
      }
      recognition.onerror = event => {
        if (active.current !== recognition) return
        setError(t(event.error === 'not-allowed' ? 'chatMessages.voiceDenied' : 'chatMessages.voiceError'))
      }
      recognition.onend = () => {
        if (active.current !== recognition) return
        active.current = null
        setListening(false)
      }
      recognition.start()
      setListening(true)
    } catch {
      cancel()
      setListening(false)
      setError(t('chatMessages.voiceError'))
    }
  }

  const label = !enabled ? t('permissionsDashboard.policyBlocked') : !Recognition
    ? t('chatMessages.voiceUnsupported') : t(listening ? 'chatMessages.voiceListening' : 'chatMessages.voice')
  return (
    <>
      <button type="button" onClick={toggle} disabled={!enabled || !Recognition} aria-pressed={listening}
        aria-label={t('chatMessages.voice')} title={label}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink hover:bg-ink/[0.06] disabled:text-ink-fade aria-pressed:text-danger">
        {listening ? <Square className="h-3 w-3 fill-current" /> : <Mic className="h-4 w-4" strokeWidth={1.7} />}
      </button>
      {error && <span role="alert" className="order-last w-full px-2 py-1 text-xs text-danger">{error}</span>}
    </>
  )
}

export default function PreviewAnnotationBar({
  filePath = '',
  filename = '',
  isGenerating = false,
  page = '',
  hosted = false,
  onRepick,
  draft,
  updateDraft,
  onInsertRevision,
  onSendRevision,
  t,
}) {
  const { location = '', note = '', request, failed, target } = draft
  const review = useReviewComments()
  const [viewport] = useState(() => Symbol())
  const editing = draft.editId && review?.items.find(item => item.id === draft.editId)
  const [details, setDetails] = useState(false)
  const sending = Boolean(request)
  const picking = draft.picking && !sending && !hosted
  const compact = Boolean(review && !picking)
  const confirmLabel = t(editing ? 'chatPreview.saveComment' : 'chatPreview.addComment')
  const hint = review?.items.length
    ? t('chatPreview.continuePicking', { count: review.items.length })
    : t(page || /\.pdf$/i.test(filename) ? 'chatPreview.regionHint' : 'chatPreview.pickHint')
  const [dragging, setDragging] = useState(false)
  // Only the current viewport can show the outline. Keep the description
  // across tab switches, since a reopened preview may have scrolled.
  const [anchor, setAnchor] = useState(null)
  const box = !picking && target && anchor
  const above = box && box.top > 100 - box.top - box.height
  const offset = box ? Math.min(55, above ? 100 - box.top : box.top + box.height) : 0
  const position = { [above || !box ? 'bottom' : 'top']: 'calc(' + offset + '% + 10px)' }
  const pendingRef = useRef(false)
  const noteInputRef = useRef(null)

  useEffect(() => {
    noteInputRef.current?.focus({ preventScroll: true })
  }, [filePath, filename, target, picking])

  const comment = { page, filePath, filename, target, location, note }
  const canSubmit = Boolean(note.trim() && (!page || target)) && !sending && !picking

  const dismiss = () => {
    const pane = noteInputRef.current?.closest('.chat-preview-pane, #right-workbench')
    updateDraft({ open: false, picking: false })
    pane?.querySelector('[data-testid="preview-annotate-toggle"], [data-testid="workbench-tool-select"]')?.focus({ preventScroll: true })
  }

  const continuePicking = () => {
    setDetails(false)
    setAnchor(null)
    updateDraft({ open: true, picking: true, editId: null, target: null, note: '', location: '', failed: false })
  }

  const addComment = () => {
    if (!canSubmit) return
    const entry = { ...comment, viewport, box: target ? anchor : null, id: editing?.id }
    review.save(entry)
    continuePicking()
  }

  const handleSend = async () => {
    if (!canSubmit || pendingRef.current || isGenerating || typeof onSendRevision !== 'function') return
    pendingRef.current = true
    const token = Symbol()
    updateDraft({ request: token, failed: false })
    let accepted = false
    try {
      accepted = await onSendRevision(revisionPrompt(comment, t)) === true
    } catch {
      // The send flow could not confirm acceptance. Retain the draft for review.
    } finally {
      pendingRef.current = false
      updateDraft(accepted ? null : { request: null, failed: true }, token)
    }
  }

  const handleInsert = () => {
    if (!canSubmit || pendingRef.current || typeof onInsertRevision !== 'function') return
    if (onInsertRevision(revisionPrompt(comment, t)) !== false) updateDraft(null)
  }

  const handleKeyDown = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent?.isComposing) {
      event.preventDefault()
      if (event.repeat) return
      if (review) addComment()
      else if (typeof onSendRevision === 'function' && !isGenerating) handleSend()
      else if (typeof onInsertRevision === 'function') handleInsert()
      return
    }
    if (event.key === 'Escape' && !event.nativeEvent?.isComposing) {
      event.preventDefault()
      event.stopPropagation()
      if (compact && details) {
        setDetails(false)
        noteInputRef.current?.focus()
      } else if (compact) continuePicking()
      else dismiss()
    }
  }

  return (
    <>
      {!hosted && (picking || box) && (
        <PreviewSelection
          picking={picking}
          selectedBox={box}
          onSelect={({ box: selectedBox, ...description }) => {
            setAnchor(selectedBox)
            updateDraft({ target: description, picking: false, failed: false })
          }}
          onDrag={setDragging}
          t={t}
        />
      )}
      {review && picking && review.items.map((item, index) => {
        if (item.viewport !== viewport || !item.box) return null
        return (
          <button key={item.id} type="button" data-testid="preview-comment-pin"
            title={item.note} aria-label={t('chatPreview.editComment', { number: index + 1 })}
            onClick={() => {
              setAnchor(item.box)
              updateDraft({ editId: item.id, target: item.target, note: item.note, location: item.location, picking: false })
            }}
            style={{ left: 'clamp(14px, ' + item.box.left + '%, 100% - 14px)', top: 'clamp(14px, ' + item.box.top + '%, 100% - 14px)' }}
            className="absolute z-40 flex h-6 min-w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-white bg-focus px-1 text-xs font-semibold text-white shadow-md hover:scale-110">
            {index + 1}
          </button>
        )
      })}
      <section
        style={hosted ? undefined : position}
        data-testid="preview-annotation-bar"
        onKeyDown={handleKeyDown}
        aria-busy={sending}
        aria-label={t('chatPreview.annotateTitle')}
        className={compact
          ? `${hosted ? 'my-1.5 w-[calc(100%-1rem)] shrink-0' : 'absolute inset-x-2 z-40 max-h-[calc(45%-12px)]'} mx-auto max-w-[19rem] overflow-y-auto rounded-[22px] border border-ink/10 bg-paper p-1.5 shadow-lg`
          : hosted
          ? 'shrink-0 border-b border-ink/10 bg-paper p-2'
          : `absolute inset-x-2 z-40 mx-auto max-h-[calc(45%-12px)] overflow-y-auto border border-ink/10 bg-paper shadow-lg
            ${picking ? 'flex max-w-xs items-center gap-2 rounded-full px-3 py-2 focus-within:ring-1 focus-within:ring-focus/40' : 'max-w-sm rounded-2xl p-2.5'}
            ${dragging ? 'pointer-events-none opacity-0' : ''}`}
      >
        {(!compact || details) && <div className={picking ? 'contents' : 'flex items-center gap-1.5 text-xs px-1.5'}>
          <RequestChangesIcon />
          {!picking && (
            <span className="min-w-0 flex-1 truncate font-medium text-ink" title={target?.label} aria-live="polite">
              {target?.title || target?.label || filename}
            </span>
          )}
          {!sending && !picking && (
            <button type="button" data-testid="preview-repick" className="shrink-0 text-accent-ink hover:underline"
              onClick={() => {
                setDetails(false)
                if (onRepick) onRepick()
                else updateDraft({ picking: true })
              }}>
              {t('chatPreview.repick')}
            </button>
          )}
          {target && !picking && !page && !sending && (
            <button type="button" className="shrink-0 text-ink-soft hover:underline"
              onClick={() => updateDraft({ target: null, picking: false })}>
              {t('chatPreview.clearTarget')}
            </button>
          )}
          <button
            type="button"
            onClick={review && !picking ? continuePicking : dismiss}
            aria-label={t('chatPreview.dismissMessage')}
            className="order-last flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-fade hover:bg-ink/[0.06] hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>}

        {(!compact || details) && !page && !picking && <div className="mt-2 flex flex-wrap items-center gap-1.5">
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
          {!target && <div className="flex flex-wrap items-center gap-1">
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
          </div>}
        </div>}

        <div className={compact ? 'flex flex-wrap items-center gap-1' : picking ? 'contents' : 'mt-2 flex flex-wrap items-end gap-2'}>
          <textarea
            ref={noteInputRef}
            rows={compact || picking ? 1 : 2}
            value={note}
            readOnly={sending || Boolean(page && picking)}
            onClick={() => { if (picking && !page) updateDraft({ picking: false }) }}
            onChange={(event) => updateDraft({ note: event.target.value, picking: false, failed: false })}
            placeholder={picking ? hint : compact ? t('chatPreview.addComment') + '…' : t('chatPreview.annotateNotePlaceholder')}
            data-testid="preview-annotation-note"
            aria-label={t('chatPreview.annotateTitle')}
            className={compact
              ? 'min-h-5 max-h-24 min-w-0 flex-1 resize-none bg-transparent py-0 pl-2.5 text-[0.8125rem] leading-5 text-ink placeholder:text-ink-fade [field-sizing:content] focus:!outline-none'
              : picking
              ? 'h-5 min-w-0 flex-1 resize-none overflow-hidden bg-transparent text-xs leading-5 text-ink outline-none! placeholder:text-ink-soft'
              : 'min-w-0 flex-[1_1_22rem] resize-none rounded-lg bg-paper-2 px-2.5 py-2 text-[0.8125rem] leading-relaxed text-ink outline-none! placeholder:text-ink-fade focus:ring-1 focus:ring-focus/50'}
          />
          {compact && (
            <>
              <button type="button" aria-label={t('workbench.moreActions')} title={t('workbench.moreActions')}
                aria-expanded={details} onClick={() => setDetails(!details)}
                className="flex h-7 w-6 items-center justify-center rounded-full text-ink-fade hover:bg-ink/[0.06] aria-expanded:bg-ink/10">
                <Ellipsis className="h-4 w-4" />
              </button>
              <CommentVoice note={note} onResult={value => updateDraft({ note: value, failed: false })} t={t} />
              <button type="button" data-testid="preview-add-comment" aria-label={confirmLabel} title={confirmLabel}
                disabled={!canSubmit} onClick={addComment}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink text-paper transition-opacity hover:opacity-85 disabled:opacity-35">
                <Check className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
              </button>
              {details && editing && (
                <button type="button" className="order-last w-full py-1 text-xs text-danger"
                  onClick={() => { review.remove(editing.id); continuePicking() }}>
                  {t('chatPreview.deleteComment')}
                </button>
              )}
            </>
          )}
          {!review && !picking && <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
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
          </div>}
        </div>
        {failed && !picking && <p role="alert" className="mt-2 text-xs text-danger">{t('chatPreview.annotateUnconfirmed')}</p>}
      </section>
    </>
  )
}
