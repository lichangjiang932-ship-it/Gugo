import { useId } from 'react'
import FileNameLabel from '../../../components/FileNameLabel.jsx'
import FileTypeGlyph from '../../../components/FileTypeGlyph.jsx'

const OPERATION_KEYS = new Map([
  ['add', 'diffReview.changeAdded'], ['A', 'diffReview.changeAdded'],
  ['delete', 'diffReview.changeDeleted'], ['D', 'diffReview.changeDeleted'],
  ['update', 'diffReview.changeModified'], ['M', 'diffReview.changeModified'],
  ['move', 'diffReview.changeRenamed'], ['R', 'diffReview.changeRenamed'],
  ['?', 'diffReview.changeUntracked'],
])

export default function ChangedFileRow({ displayPath, change, selected, label, showZeroCounts = false, onClick, testId, t }) {
  const detailsId = useId()
  const normalized = displayPath.replace(/\\/gu, '/')
  const separator = normalized.lastIndexOf('/')
  const name = normalized.slice(separator + 1)
  const folder = separator === 0 ? '/' : normalized.slice(0, Math.max(separator, 0))
  const operation = OPERATION_KEYS.get(change.operation || change.status?.[0]) || 'diffReview.changeTouched'
  const { additions = 0, deletions = 0 } = change
  const showCounts = showZeroCounts || additions > 0 || deletions > 0

  return (
    <button
      type="button"
      data-testid={testId}
      data-path={displayPath}
      data-selected={selected || undefined}
      data-changed="true"
      aria-current={selected || undefined}
      aria-label={label}
      aria-describedby={label ? detailsId : undefined}
      onClick={onClick}
      title={label || displayPath}
      className={`flex min-h-8 w-full min-w-0 items-center gap-1.5 rounded-control px-2 py-1 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus motion-safe:transition-colors ${selected ? 'bg-[var(--color-selected)] text-ink' : 'text-ink-soft hover:bg-[var(--color-row-hover)] hover:text-ink'}`}
    >
      <FileTypeGlyph name={name} size={14} />
      <span className="min-w-0 flex-1">
        <FileNameLabel value={name} className="w-full font-medium" />
        {folder && <span className="block truncate text-meta text-ink-fade" title={folder}>{folder}</span>}
      </span>
      <span id={detailsId} className="flex shrink-0 items-center gap-1.5">
        <span className="rounded-control bg-ink/5 px-1 text-meta text-ink-soft">{t(operation)}</span>
        {showCounts && (
          <span className="flex gap-1 font-mono text-meta tabular-nums">
            <span className="text-success">+{additions}</span>
            <span className="text-danger">−{deletions}</span>
          </span>
        )}
      </span>
    </button>
  )
}
