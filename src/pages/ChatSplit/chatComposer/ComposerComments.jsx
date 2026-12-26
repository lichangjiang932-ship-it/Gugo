import { useId, useRef, useState } from 'react'
import { ChevronDown, CircleAlert, Globe2, X } from 'lucide-react'
import FileNameLabel from '../../../components/FileNameLabel.jsx'
import FileTypeGlyph from '../../../components/FileTypeGlyph.jsx'
import { sameReviewFile } from '../preview/reviewComments.js'
import RequestChangesIcon from '../preview/RequestChangesIcon.jsx'

function sourceOf(item) {
  return item.page || item.filePath || item.filename
}

function CommentSource({ item }) {
  const source = sourceOf(item)
  if (!source) return null
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-2.5 pb-1 pt-2 text-xs font-medium text-ink-soft" title={source}>
      {item.page ? (
        <>
          <Globe2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{source}</span>
        </>
      ) : (
        <>
          <FileTypeGlyph name={item.filename || source} size={15} />
          <FileNameLabel value={item.filename || source} />
        </>
      )}
    </div>
  )
}

export default function ComposerComments({ review, t }) {
  const [expanded, setExpanded] = useState(false)
  const toggle = useRef(null)
  const listId = useId()
  const { items, save, remove } = review
  const title = t('chatPreview.comments', { count: items.length })
  const invalid = items.some(item => !item.note.trim())
  const summary = invalid ? t('chatPreview.emptyComment') : items.at(-1).note

  const handleKeyDown = event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || !expanded) return
    event.preventDefault()
    event.stopPropagation()
    setExpanded(false)
    toggle.current?.focus({ preventScroll: true })
  }

  return (
    <section data-testid="composer-comments" onKeyDown={handleKeyDown}
      className={`mb-2 min-w-0 bg-ink/[0.045] text-xs text-ink ${expanded
        ? 'w-full rounded-xl'
        : 'w-fit max-w-[min(100%,14rem)] self-start rounded-full'}`}>
      <button ref={toggle} type="button" aria-expanded={expanded} aria-controls={listId}
        onClick={() => setExpanded(!expanded)}
        title={expanded ? title : summary}
        className={`flex w-full min-w-0 items-center gap-1.5 text-left transition-colors hover:bg-ink/[0.05] ${expanded
          ? 'rounded-xl px-2.5 py-2'
          : 'rounded-full px-2 py-1.5'}`}>
        {invalid ? <CircleAlert aria-hidden="true" className="h-4 w-4 shrink-0 text-danger" /> : <RequestChangesIcon />}
        <span className="shrink-0 font-medium" aria-live="polite">{title}</span>
        {!expanded && <span className={`min-w-0 truncate ${invalid ? 'text-danger' : 'text-ink-soft'}`}>{summary}</span>}
        <ChevronDown aria-hidden="true" className={`ml-auto h-3.5 w-3.5 shrink-0 text-ink-fade transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>
      <ol id={listId} hidden={!expanded}
        className="max-h-[min(15rem,32dvh)] overflow-y-auto overscroll-contain border-t border-ink/[0.07] pb-1.5">
        {expanded && items.map((item, index) => {
          const previous = items[index - 1]
          const startsGroup = !previous || (item.page ? item.page !== previous.page : !sameReviewFile(previous, item))
          const target = [item.location, item.target?.title || item.target?.label].filter(Boolean).join(' · ')
          const empty = !item.note.trim()
          const errorId = listId + '-error-' + item.id
          return (
            <li key={item.id} className={startsGroup && index ? 'mt-1 border-t border-ink/[0.07]' : ''}>
              {startsGroup && <CommentSource item={item} />}
              <div className="mx-1 flex min-w-0 items-start gap-2 rounded-lg px-1.5 py-1.5 hover:bg-ink/[0.025] focus-within:bg-paper focus-within:ring-1 focus-within:ring-focus/30">
                <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-focus px-1 text-[0.6875rem] font-medium tabular-nums text-white">
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <textarea rows={1} aria-label={t('chatPreview.editComment', { number: index + 1 })}
                    aria-invalid={empty} aria-describedby={empty ? errorId : undefined}
                    value={item.note} onChange={event => save({ ...item, note: event.target.value })}
                    className="block max-h-20 min-h-5 w-full resize-none bg-transparent p-0 text-[0.8125rem] leading-5 text-ink [field-sizing:content] focus:outline-none!" />
                  {target && <p className="mt-0.5 truncate text-[0.6875rem] leading-4 text-ink-fade"
                    title={[item.location, item.target?.label].filter(Boolean).join(' · ')}>{target}</p>}
                  {empty && <p id={errorId} role="alert" className="text-danger">{t('chatPreview.emptyComment')}</p>}
                </div>
                <button type="button" aria-label={t('chatPreview.deleteComment') + ' ' + (index + 1)}
                  title={t('chatPreview.deleteComment')} onClick={() => remove(item.id)}
                  className="-my-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-fade transition-colors hover:bg-danger/10 hover:text-danger">
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </li>
          )
        })}
      </ol>
    </section>
  )
}
