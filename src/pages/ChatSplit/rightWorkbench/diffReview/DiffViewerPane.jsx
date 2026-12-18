import { useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, MessageSquarePlus } from 'lucide-react'
import { highlightChangedWords } from '../../../../lib/diffRows.js'
import { isCompositionEvent } from '../../../../lib/compositionEvent.js'

const ROW_TINT = Object.freeze({
  added: 'diff-row-added',
  removed: 'diff-row-removed',
  changed: 'diff-row-changed',
  context: '',
  filler: 'diff-row-filler',
})

function rowKey(file, row, index) {
  return `${file}:${row.newNumber ?? `o${row.oldNumber}`}:${index}`
}

function isWhitespaceOnly(row) {
  return row.kind === 'changed' && String(row.oldText).trim() === String(row.newText).trim()
}

function LineText({ parts, wrap }) {
  return (
    <span className={wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}>
      {parts.map((part, index) => (
        <span key={index} className={part.changed ? 'diff-word' : undefined}>{part.text}</span>
      ))}
    </span>
  )
}

/**
 * One changed row. The gutter carries the line numbers and the comment entry —
 * the blue plus shows on hover, exactly where the eye already is.
 */
function Row({ comment, draft, onComment, onDraftChange, onSaveComment, onCancelComment, row, rowId, t, view }) {
  const changed = row.kind === 'changed'
  const tint = changed ? '' : ROW_TINT[row.kind] || ''
  const words = view.highlightWords && changed
    ? highlightChangedWords(row.oldText, row.newText)
    : null
  const lineClass = `min-w-0 px-2 font-mono ${view.wordWrap ? 'break-all' : ''}`
  const textClass = view.wordWrap ? 'whitespace-pre-wrap' : 'whitespace-pre'
  const marker = changed || row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' '
  const comments = comment || []
  const showDraft = draft?.rowId === rowId
  return (
    <div className={`group grid grid-cols-[3.2rem_3.2rem_1fr] text-xs leading-5 ${tint}`} data-testid="diff-row" data-kind={row.kind}>
      {changed && (
        <>
          <span className="diff-row-removed select-none border-r border-ink/5 px-1 text-right font-mono text-ink-fade">{row.oldNumber}</span>
          <span className="diff-row-removed border-r border-ink/5" />
          <span className={`diff-row-removed ${lineClass}`}>
            <span className="select-none pr-1.5 text-ink-fade">−</span>
            {words ? <LineText parts={words.oldParts} wrap={view.wordWrap} /> : <span className={textClass}>{row.oldText}</span>}
          </span>
        </>
      )}
      <span className="select-none border-r border-ink/5 px-1 text-right font-mono text-ink-fade">{changed ? '' : row.oldNumber ?? ''}</span>
      <span className="flex items-center justify-end gap-0.5 border-r border-ink/5 px-1 font-mono text-ink-fade">
        <button
          type="button"
          data-testid="diff-comment-add"
          aria-label={t('diffReview.addComment')}
          title={t('diffReview.addComment')}
          onClick={() => onComment(rowId, row)}
          disabled={!!draft}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-accent text-paper opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 disabled:pointer-events-none [@media(hover:none)]:opacity-100"
        >
          <MessageSquarePlus className="h-3 w-3" aria-hidden="true" />
        </button>
        {row.newNumber ?? ''}
      </span>
      <span className={`${lineClass} ${changed ? 'diff-row-added' : ''}`}>
        <span className="select-none pr-1.5 text-ink-fade">{marker}</span>
        {words ? <LineText parts={words.newParts} wrap={view.wordWrap} /> : <span className={textClass}>{row.kind === 'removed' ? row.oldText : row.newText}</span>}
      </span>
      {(comments.length > 0 || showDraft) && (
        <div className="col-span-3 border-t border-ink/5 bg-paper-2/50 px-2 py-1.5" data-testid="diff-inline-comment">
          {comments.map((entry) => (
            <p key={entry.id} className="flex items-start gap-2 py-0.5 text-xs text-ink-soft">
              <span className="min-w-0 flex-1">{entry.text}</span>
              <button type="button" className="shrink-0 text-xs text-ink-fade hover:text-danger" onClick={() => entry.onRemove?.()}>
                {t('diffReview.cancel')}
              </button>
            </p>
          ))}
          {showDraft && (
            <div className="flex items-center gap-2 py-0.5">
              <input
                autoFocus
                value={draft.text}
                data-testid="diff-comment-input"
                placeholder={t('diffReview.commentPlaceholder')}
                onChange={(event) => onDraftChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.defaultPrevented || isCompositionEvent(event)) return
                  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancelComment() }
                  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSaveComment() }
                }}
                className="h-7 min-w-0 flex-1 rounded-control border border-ink/15 bg-paper px-2 text-xs text-ink outline-none focus:border-focus"
              />
              <button type="button" data-testid="diff-comment-save" className="text-xs text-accent" onClick={onSaveComment}>{t('diffReview.save')}</button>
              <button type="button" data-testid="diff-comment-cancel" className="text-xs text-ink-fade" onClick={onCancelComment}>{t('diffReview.cancel')}</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function SideRow({ comment, draft, onCancelComment, onComment, onDraftChange, onSaveComment, row, rowId, t, view }) {
  const words = view.highlightWords && row.kind === 'changed' ? highlightChangedWords(row.oldText, row.newText) : null
  const half = (side) => {
    const isOld = side === 'old'
    const number = isOld ? row.oldNumber : row.newNumber
    const text = isOld ? row.oldText : row.newText
    const tinted = row.kind === 'changed' ? 'diff-row-changed'
      : (isOld && row.kind === 'removed') ? 'diff-row-removed'
        : (!isOld && row.kind === 'added') ? 'diff-row-added' : ''
    return (
      <div className={`grid min-w-0 grid-cols-[3rem_1fr] ${tinted}`} data-testid={`diff-side-${side}`}>
        <span className="select-none border-r border-ink/5 px-1 text-right font-mono text-ink-fade">{number ?? ''}</span>
        <span className={`min-w-0 px-2 font-mono ${view.wordWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}>
          {words ? <LineText parts={isOld ? words.oldParts : words.newParts} wrap={view.wordWrap} /> : text || ' '}
        </span>
      </div>
    )
  }
  const comments = comment || []
  const showDraft = draft?.rowId === rowId
  return (
    <div className="border-b border-ink/5" data-testid="diff-row" data-kind={row.kind} data-side-by-side="true">
      <div className="group grid grid-cols-2 divide-x divide-ink/10 text-xs leading-5">
        {half('old')}
        <div className="relative min-w-0">
          {half('new')}
          <button
            type="button"
            data-testid="diff-comment-add"
            aria-label={t('diffReview.addComment')}
            title={t('diffReview.addComment')}
            onClick={() => onComment(rowId, row)}
            disabled={!!draft}
            className="absolute right-1 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-paper opacity-0 group-hover:opacity-100 focus-visible:opacity-100 disabled:pointer-events-none [@media(hover:none)]:opacity-100"
          >
            <MessageSquarePlus className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      </div>
      {(comments.length > 0 || showDraft) && (
        <div className="bg-paper-2/50 px-2 py-1.5" data-testid="diff-inline-comment">
          {comments.map((entry) => (
            <p key={entry.id} className="flex items-start gap-2 py-0.5 text-xs text-ink-soft">
              <span className="min-w-0 flex-1">{entry.text}</span>
              <button type="button" className="shrink-0 text-xs text-ink-fade hover:text-danger" onClick={() => entry.onRemove?.()}>
                {t('diffReview.cancel')}
              </button>
            </p>
          ))}
          {showDraft && (
            <div className="flex items-center gap-2 py-0.5">
              <input
                autoFocus
                value={draft.text}
                data-testid="diff-comment-input"
                placeholder={t('diffReview.commentPlaceholder')}
                onChange={(event) => onDraftChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.defaultPrevented || isCompositionEvent(event)) return
                  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancelComment() }
                  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSaveComment() }
                }}
                className="h-7 min-w-0 flex-1 rounded-control border border-ink/15 bg-paper px-2 text-xs text-ink outline-none focus:border-focus"
              />
              <button type="button" data-testid="diff-comment-save" className="text-xs text-accent" onClick={onSaveComment}>{t('diffReview.save')}</button>
              <button type="button" data-testid="diff-comment-cancel" className="text-xs text-ink-fade" onClick={onCancelComment}>{t('diffReview.cancel')}</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * One file's diff. Side by side puts the old line on the left and the new one on
 * the right inside a single scroll container, so the two columns cannot drift
 * apart; unified is the default, matching the reference.
 */
export default function DiffViewerPane({
  comments = [],
  diff,
  file,
  initialCollapsed = false,
  onAddComment,
  onDraftActiveChange,
  onRemoveComment,
  t,
  view,
}) {
  const [collapsed, setCollapsed] = useState(initialCollapsed)
  const [draft, setDraft] = useState(null)
  const scroll = useRef(null)
  const [cursor, setCursor] = useState(null)
  const { rows, starts } = useMemo(() => {
    const rows = [], starts = []
    let changing = false
    for (const [index, row] of (diff?.rows || []).entries()) {
      if (view.hideWhitespace && isWhitespaceOnly(row)) continue
      const changed = ['added', 'removed', 'changed'].includes(row.kind)
      if (changed && !changing) starts.push(index)
      changing = changed
      rows.push({ row, index })
    }
    return { rows, starts }
  }, [diff, view.hideWhitespace])
  const active = cursor?.starts === starts ? cursor.position : -1
  const jump = direction => {
    if (!starts.length || collapsed || draft) return
    const position = active < 0 ? (direction > 0 ? 0 : starts.length - 1) : (active + direction + starts.length) % starts.length
    setCursor({ starts, position })
    scroll.current?.querySelector(`[data-change-row="${starts[position]}"]`)?.scrollIntoView?.({ block: 'center', behavior: 'instant' })
  }
  if (!file) {
    return <div className="min-h-0 flex-1 overflow-auto p-3" data-testid="diff-viewer-pane"><p className="text-xs text-ink-fade" data-testid="diff-empty">{t('diffReview.emptyDiff')}</p></div>
  }
  const commentsByRow = new Map()
  for (const entry of comments) {
    const list = commentsByRow.get(entry.rowId) || []
    list.push({ ...entry, onRemove: () => onRemoveComment?.(entry.id) })
    commentsByRow.set(entry.rowId, list)
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="diff-viewer-pane" data-file={file.path}
      onKeyDown={event => {
        if (event.key !== 'F7' || event.defaultPrevented || draft || isCompositionEvent(event)) return
        event.preventDefault()
        jump(event.shiftKey ? -1 : 1)
      }}>
      <div className="flex shrink-0 items-center gap-2 border-b border-ink/10 px-2.5 py-1.5 text-xs">
        <button type="button" data-testid="diff-file-collapse" disabled={!!draft} aria-label={t(collapsed ? 'diffReview.expandAll' : 'diffReview.collapseAll')} aria-expanded={!collapsed} onClick={() => setCollapsed((value) => !value)}
          className="flex h-5 w-5 items-center justify-center rounded-control text-ink-fade hover:text-ink">
          {collapsed ? <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
        </button>
        <span className="min-w-0 flex-1 truncate text-left font-medium text-ink" dir="rtl" title={file.path}>
          <bdi dir="ltr">{file.displayPath || file.path}</bdi>
        </span>
        <span className="shrink-0 font-mono text-accent">+{diff?.additions ?? 0}</span>
        <span className="shrink-0 font-mono text-danger">−{diff?.deletions ?? 0}</span>
      </div>
      {!collapsed && starts.length > 0 && (
        <div className="flex shrink-0 items-center gap-1 border-b border-ink/10 px-2 py-1 text-xs text-ink-soft">
          <span className="mr-auto tabular-nums" aria-live="polite">{t('diffReview.groups', { current: active < 0 ? '–' : active + 1, count: starts.length })}</span>
          {[-1, 1].map(direction => {
            const label = t(direction < 0 ? 'diffReview.previousChange' : 'diffReview.nextChange')
            return <button type="button" key={direction} onClick={() => jump(direction)} disabled={!!draft}
              data-testid={direction < 0 ? 'diff-prev-change' : 'diff-next-change'} aria-label={label} title={label}
              className="rounded-control p-1.5 hover:bg-ink/5 disabled:opacity-40">
              {direction < 0 ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          })}
        </div>
      )}
      {!collapsed && (
        <div ref={scroll} tabIndex={0} className="min-h-0 flex-1 overflow-auto" data-testid="diff-rows">
          {diff?.status === 'loading' && <p className="px-3 py-2 text-xs text-ink-fade">{t('diffReview.loading')}</p>}
          {diff?.status === 'error' && <p role="alert" className="px-3 py-2 text-xs text-danger">{diff.error || t('diffReview.failed')}</p>}
          {diff?.status === 'ready' && rows.length === 0 && <p className="px-3 py-2 text-xs text-ink-fade">{t('diffReview.noTextDiff')}</p>}
          <div>
            {rows.map(({ row, index }, position) => {
              const rowId = rowKey(file.path, row, index)
              if (row.kind === 'filler') {
                return position < rows.length - 1 ? <div key={rowId} aria-hidden="true" className="h-2 border-y border-ink/5" /> : null
              }
              const shared = {
                comment: commentsByRow.get(rowId), draft, onCancelComment: () => { setDraft(null); onDraftActiveChange?.(false) },
                onComment: (id, target) => { setDraft({ rowId: id, row: target, text: '' }); onDraftActiveChange?.(true) },
                onDraftChange: (text) => setDraft((current) => (current ? { ...current, text } : current)),
                onSaveComment: () => {
                  if (!draft?.text?.trim()) { setDraft(null); onDraftActiveChange?.(false); return }
                  onAddComment?.({
                    id: `${rowId}:${Date.now()}`, rowId, path: file.path, side: row.newNumber == null ? 'old' : 'new',
                    line: row.newNumber ?? row.oldNumber ?? 0,
                    codeLine: row.newNumber == null ? row.oldText : row.newText, text: draft.text.trim(),
                  })
                  setDraft(null)
                  onDraftActiveChange?.(false)
                },
                row, rowId, t, view,
              }
              return <div key={rowId} data-change-row={index} aria-current={starts[active] === index ? 'location' : undefined}
                className={starts[active] === index ? 'border-l-2 border-accent bg-accent/5' : ''}>
                {view.sideBySide ? <SideRow {...shared} /> : <Row {...shared} />}
              </div>
            })}
          </div>
        </div>
      )}
    </div>
  )
}
