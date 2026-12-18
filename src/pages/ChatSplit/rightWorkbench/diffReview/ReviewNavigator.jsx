import { useState } from 'react'
import { Check, ChevronLeft, ChevronRight, ChevronsRight } from 'lucide-react'

const button = 'inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-control px-1 text-xs text-ink-soft hover:bg-ink/5 disabled:opacity-35'

export default function ReviewNavigator({ files, selected, versions, onSelect, locked, ready, t }) {
  const [reviewed, setReviewed] = useState(new Map())
  const index = files.findIndex(file => file.path === selected)
  if (index < 0) return null
  // Exact local snapshot identity, not path or line counts. A replaced diff
  // must be reviewed again even if it has exactly the same number of lines.
  const seen = path => reviewed.has(path) && reviewed.get(path) === versions[path]
  const count = files.filter(file => seen(file.path)).length
  const jump = delta => onSelect(files[(index + delta + files.length) % files.length].path)
  const next = [...files.slice(index + 1), ...files.slice(0, index)].find(file => !seen(file.path))
  const mark = () => {
    const updated = new Map(reviewed)
    if (seen(selected)) updated.delete(selected)
    else updated.set(selected, versions[selected])
    setReviewed(updated)
  }
  return (
    <div data-testid="review-navigator" className="flex shrink-0 flex-wrap items-center gap-1 border-b border-ink/10 bg-ink/[0.015] px-2 py-1 text-xs">
      <button type="button" className={button} aria-label={t('diffReview.prevFile')} title={t('diffReview.prevFile')}
        disabled={locked || files.length < 2} onClick={() => jump(-1)}><ChevronLeft size={14} /></button>
      <span className="font-mono tabular-nums text-ink-soft">{index + 1}/{files.length}</span>
      <button type="button" className={button} data-testid="review-next-file" aria-label={t('diffReview.nextFile')} title={t('diffReview.nextFile')}
        disabled={locked || files.length < 2} onClick={() => jump(1)}><ChevronRight size={14} /></button>
      <span className="mr-auto text-ink-fade" role="status">{t('diffReview.reviewCount', { done: count, total: files.length })}</span>
      <button type="button" aria-pressed={seen(selected)} disabled={!ready || locked} onClick={mark}
        data-testid="review-toggle" className={button + (seen(selected) ? ' bg-accent/10 text-accent-ink' : '')}>
        <Check size={13} />{t(seen(selected) ? 'diffReview.reviewed' : 'diffReview.mark')}
      </button>
      <button type="button" className={button} title={t('diffReview.nextPending')} aria-label={t('diffReview.nextPending')}
        disabled={locked || !next} onClick={() => onSelect(next.path)}><ChevronsRight size={15} /></button>
    </div>
  )
}
