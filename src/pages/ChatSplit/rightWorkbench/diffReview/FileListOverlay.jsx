import { useEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen, RefreshCw, Search, X } from 'lucide-react'
import { isCompositionEvent } from '../../../../lib/compositionEvent.js'
import { workspaceRelativePath } from '../../../../lib/sessionChanges.js'
import ChangedFileRow from '../ChangedFileRow.jsx'
import WorkspaceFileTree from '../WorkspaceFileTree.jsx'

/** Supplied change entries are never a request to browse the workspace, even when empty. */
export default function FileListOverlay({ entries = null, selectedPath = '', onClose, onPick, rootPath, t, workspaceSearch = false, returnFocusRef, workspaceRevision = '' }) {
  const [term, setTerm] = useState('')
  const [manualRefresh, setManualRefresh] = useState(0)
  const refreshKey = JSON.stringify([workspaceRevision, manualRefresh])
  const fieldRef = useRef(null)
  const supplied = Array.isArray(entries)

  useEffect(() => {
    // The full-width workspace tree makes its opener inert before this effect.
    // Remember the explicit trigger rather than a browser-dependent blur target.
    const previous = returnFocusRef?.current || document.activeElement
    fieldRef.current?.focus?.()
    return () => { if (previous?.isConnected) previous.focus?.() }
  }, [returnFocusRef])

  const searchLabel = t(supplied ? 'diffReview.searchChangedFiles' : workspaceSearch ? 'diffReview.workspaceSearch' : 'diffReview.filterListedFiles')
  const needle = term.trim().replace(/\\/gu, '/').toLowerCase()
  const visible = useMemo(() => (entries || []).filter(entry => typeof entry?.path === 'string' && entry.path)
    .map(entry => ({ ...entry, displayPath: entry.displayPath || workspaceRelativePath(entry.path, rootPath) }))
    .filter(entry => !needle || entry.displayPath.toLowerCase().includes(needle)), [entries, needle, rootPath])

  return (
    <div data-testid="diff-file-list" role="dialog" aria-label={t('diffReview.showFiles')} onKeyDown={event => {
      if (event.key === 'Escape' && !isCompositionEvent(event)) { event.preventDefault(); event.stopPropagation(); onClose?.() }
    }} className={`absolute inset-y-0 left-0 z-20 flex flex-col bg-surface ${workspaceSearch && !supplied ? 'w-full' : 'w-[min(280px,100%)] border-r border-ink/10 shadow-xl'}`}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-ink/10 px-2">
        <Search className="h-3.5 w-3.5 shrink-0 text-ink-fade" aria-hidden="true" />
        <input
          ref={fieldRef}
          type="text"
          value={term}
          onChange={(event) => setTerm(event.target.value)}
          placeholder={searchLabel}
          aria-label={searchLabel}
          className="h-7 min-w-0 flex-1 rounded-control border-0 bg-transparent px-1 text-xs text-ink outline-none placeholder:text-ink-fade focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
        />
        {!supplied && rootPath && (
          <button type="button" data-testid="workspace-tree-refresh" aria-label={t('foundation.refreshFiles')}
            title={t('foundation.refreshFiles')} onClick={() => setManualRefresh(value => value + 1)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-ink-fade hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          data-testid="diff-file-list-close"
          aria-label={t('diffReview.hideFiles')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-ink-fade motion-safe:transition-colors hover:bg-ink/[0.06] hover:text-ink"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      {workspaceSearch && !supplied && rootPath && (
        <div className="flex min-w-0 shrink-0 items-center gap-2 px-3 pb-1 pt-2 text-xs font-semibold text-ink-soft" title={rootPath}>
          <FolderOpen className="h-4 w-4 shrink-0 text-ink-fade" aria-hidden="true" />
          <span data-testid="workbench-tree-root" className="truncate">{rootPath.split(/[\\/]/u).filter(Boolean).at(-1) || rootPath}</span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {!supplied && (rootPath
          ? <WorkspaceFileTree key={rootPath} rootPath={rootPath} needle={needle} selectedPath={selectedPath} onPick={onPick} t={t} workspaceSearch={workspaceSearch} refreshKey={refreshKey} />
          : <p className="p-3 text-xs leading-5 text-ink-fade">{t('diffReview.fileListNoFolder')}</p>)}
        {supplied && (visible.length === 0
          ? <p className="p-3 text-xs leading-5 text-ink-fade">{t('diffReview.fileListEmpty')}</p>
          : <ul>{visible.map(entry => (
            <li key={entry.path}>
              <ChangedFileRow displayPath={entry.displayPath} change={entry} selected={entry.path === selectedPath}
                onClick={() => onPick?.(entry.path)} testId="diff-file-list-row" t={t} />
            </li>
          ))}</ul>)}
      </div>
    </div>
  )
}
