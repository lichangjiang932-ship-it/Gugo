import { useEffect, useId, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react'
import FileNameLabel from '../../../components/FileNameLabel.jsx'
import FileTypeGlyph from '../../../components/FileTypeGlyph.jsx'
import useWorkspaceDirectoryTree from './useWorkspaceDirectoryTree.js'
import { searchWorkspaceFiles } from '../../../lib/workspaceFileClient.js'

const rowClass = 'flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-control px-2 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus motion-safe:transition-colors'
const idleClass = 'text-ink-soft hover:bg-[var(--color-row-hover)] hover:text-ink'

// Filtering walks only the directories already opened by the reader. Keep the
// ancestors of matching files so a result still has its actual tree location.
function findVisibleEntries(directories, rootPath, needle) {
  if (!needle) return null
  const matches = new Set()
  const visit = (path) => {
    let found = false
    for (const entry of directories.get(path)?.entries || []) {
      const childMatches = entry.type === 'directory' && visit(entry.path)
      if (childMatches || entry.displayPath.toLowerCase().includes(needle)) {
        matches.add(entry.path)
        found = true
      }
    }
    return found
  }
  visit(rootPath)
  return matches
}

function FolderEntry({ entry, tree }) {
  const id = useId()
  const expanded = tree.directories.has(entry.path)
  const Chevron = expanded ? ChevronDown : ChevronRight
  const FolderIcon = expanded ? FolderOpen : Folder
  return (
    <li>
      <button type="button" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
        aria-label={entry.displayPath} title={entry.displayPath}
        className={`${rowClass} ${idleClass}`} onClick={() => tree.toggle(entry)}>
        <Chevron className="h-3 w-3 shrink-0 text-ink-fade" aria-hidden="true" />
        <FolderIcon className="h-3.5 w-3.5 shrink-0 text-ink-fade" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
      </button>
      {expanded && (
        <div id={id} className="ms-3 border-s border-ink/10 ps-1">
          <DirectoryContents directoryPath={entry.path} tree={tree} />
        </div>
      )}
    </li>
  )
}

function DirectoryContents({ directoryPath, tree }) {
  const listing = tree.directories.get(directoryPath)
  const { matches, t, selectedPath, onPick } = tree
  if (!listing?.entries && !listing?.error) return <p role="status" className="px-2 py-1.5 text-xs text-ink-fade">{t('diffReview.folderLoading')}</p>
  if (listing.error) return <p role="alert" className="break-words px-2 py-1.5 text-xs text-danger">{listing.error}</p>
  const entries = matches ? listing.entries.filter(entry => matches.has(entry.path)) : listing.entries
  return (
    <>
      {entries.length === 0 ? (
        <p className="px-2 py-1.5 text-xs text-ink-fade">{t(matches ? 'diffReview.fileListEmpty' : 'diffReview.folderEmpty')}</p>
      ) : (
        <ul>
          {entries.map(entry => entry.type === 'directory' ? <FolderEntry key={entry.path} entry={entry} tree={tree} /> : (
            <li key={entry.path}>
              <button type="button" data-testid="diff-file-list-row" title={entry.displayPath} aria-label={entry.displayPath}
                aria-current={entry.path === selectedPath || undefined} data-selected={entry.path === selectedPath || undefined}
                className={`${rowClass} ps-[1.625rem] ${entry.path === selectedPath ? 'bg-[var(--color-selected)] text-ink' : idleClass}`}
                onClick={() => onPick?.(entry.path)}>
                <FileTypeGlyph name={entry.name} size={14} />
                <FileNameLabel value={entry.name} className="min-w-0 flex-1" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {listing.truncated && <p className="px-2 py-1.5 text-xs text-ink-fade">{t('diffReview.folderTruncated')}</p>}
    </>
  )
}

function WorkspaceSearchRows({ rootPath, needle, selectedPath, onPick, t, refreshKey }) {
  const [state, setState] = useState(null)
  const key = JSON.stringify([rootPath, needle, refreshKey])
  useEffect(() => {
    const controller = new AbortController()
    searchWorkspaceFiles({ workspacePath: rootPath, query: needle, signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setState({ key, ...result }) })
      .catch(error => { if (!controller.signal.aborted) setState({ key, error: error?.message || t('chatPreview.previewFailed') }) })
    return () => controller.abort()
  }, [key, needle, rootPath, t])
  if (state?.key !== key) return <p role="status" className="px-2 py-1.5 text-xs text-ink-fade">{t('diffReview.folderLoading')}</p>
  if (state.error) return <p role="alert" className="break-words px-2 py-1.5 text-xs text-danger">{state.error}</p>
  return <>
    {state.items.length === 0 && <p className="px-2 py-1.5 text-xs text-ink-fade">{t('diffReview.fileListEmpty')}</p>}
    <ul>{state.items.map(item => <li key={item.path}>
      <button type="button" data-testid="diff-file-list-row" title={item.relativePath} aria-label={item.relativePath}
        aria-current={selectedPath === item.path || undefined}
        className={`${rowClass} ${idleClass} ${selectedPath === item.path ? 'bg-[var(--color-selected)] text-ink' : ''}`} onClick={() => onPick?.(item.path)}>
        <FileTypeGlyph name={item.name} size={14} />
        <FileNameLabel value={item.relativePath} className="min-w-0 flex-1" />
      </button>
    </li>)}</ul>
    {state.truncated && <p role="status" className="px-2 py-1.5 text-xs text-ink-fade">{t('diffReview.workspaceSearchLimited')}</p>}
  </>
}

export default function WorkspaceFileTree({ rootPath, needle, selectedPath, onPick, t, workspaceSearch = false, refreshKey = '' }) {
  const { directories, toggle } = useWorkspaceDirectoryTree(rootPath, refreshKey)
  const matches = useMemo(() => findVisibleEntries(directories, rootPath, needle), [directories, rootPath, needle])
  const tree = { directories, matches, toggle, selectedPath, onPick, t }
  if (workspaceSearch && needle) return <WorkspaceSearchRows {...{ rootPath, needle, selectedPath, onPick, t, refreshKey }} />
  return <DirectoryContents directoryPath={rootPath} tree={tree} />
}
