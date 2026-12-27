import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Download, Eye, Files, FolderOpen, Search } from 'lucide-react'
import { normalizeVerifiedLocalFilePath } from '../../../lib/verifiedLocalFileIdentity.js'
import { classifyDirectFile, withArtifactPreviewMode } from '../../../lib/directFilePreview.js'
import { withDownloadToken } from '../../../lib/jobClient.js'
import { getAuthToken } from '../../../lib/accountClient.js'
import { openWorkspaceFile } from '../../../lib/workspaceFileClient.js'
import CurrentFileChange from '../../../components/CurrentFileChange.jsx'
import FileIdentity from '../preview/FileIdentity.jsx'
import FileNameLabel from '../../../components/FileNameLabel.jsx'
import FileTypeGlyph from '../../../components/FileTypeGlyph.jsx'
import { useAppContext } from '../../../store/AppContext.jsx'
import { chatSendScope } from '../chatSendScope.js'
import FileListOverlay from './diffReview/FileListOverlay.jsx'

function FileVisual({ artifact }) {
  if (classifyDirectFile(artifact) !== 'image' || !artifact.url) return <FileTypeGlyph name={artifact.filename} type={artifact.type} size={16} />
  return <img src={withArtifactPreviewMode(withDownloadToken(artifact.url))} alt="" loading="lazy"
    referrerPolicy="no-referrer" className="h-full w-full rounded-control object-cover" />
}

function openArtifact(event, onOpenArtifact, artifact) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  if (typeof onOpenArtifact !== 'function') return
  event.preventDefault()
  onOpenArtifact(artifact.previewArtifact || { messageId: artifact.messageId || '', content: '', preview: null, directFile: artifact })
}

function FileRow({ artifact, onOpenArtifact, onSelect, selected = false, t }) {
  const filename = artifact.filename || t('workbench.untitledArtifact')
  const snapshot = artifact.previewArtifact?.preview && !artifact.previewArtifact?.directFile
  return (
    <div
      data-selected={selected || undefined}
      className={`group flex w-full items-center rounded-control motion-safe:transition-colors ${selected ? 'bg-[var(--color-selected)]' : 'hover:bg-[var(--color-row-hover)]'}`}
      data-testid="workbench-file-row"
    >
      <a href={withArtifactPreviewMode(withDownloadToken(artifact.url))} target="_blank" rel="noopener noreferrer"
        data-testid="workbench-file-open" aria-label={t('workbench.previewFile', { filename })} aria-current={selected || undefined}
        onClick={(event) => { onSelect?.(); openArtifact(event, onOpenArtifact, artifact) }}
        className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-control px-2 py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-control"><FileVisual artifact={artifact} /></span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <FileNameLabel value={filename} className={`min-w-0 text-xs font-medium ${selected ? 'text-accent-ink' : 'text-ink'}`} />
            <span className="max-w-[40%] shrink-0 truncate text-meta uppercase text-ink-fade">{artifact.type || t('workbench.fileType')}</span>
          </span>
          {artifact.path && <span className="block truncate text-meta text-ink-fade" title={artifact.path}>{artifact.path}</span>}
          {snapshot && <span className="block text-meta text-ink-fade">{t('workbench.fileSnapshot')}</span>}
          {artifact.verificationPending && <span className="block text-meta text-ink-fade">{t('workbench.fileVerificationPending')}</span>}
        </span>
        <Eye className="h-3.5 w-3.5 shrink-0 text-ink-fade opacity-60 group-hover:opacity-100 group-focus-within:opacity-100" aria-hidden="true" />
      </a>
      {!snapshot && <a href={withDownloadToken(artifact.url)} download={artifact.filename || ''}
        aria-label={t('chatPreview.download', { filename })} title={t('chatPreview.download', { filename })}
        className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-ink-fade hover:bg-paper hover:text-accent-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus">
        <Download className="h-3.5 w-3.5" aria-hidden="true" />
      </a>}
    </div>
  )
}

/**
 * The workspace's files, with the folder itself one press away.
 *
 * This pane used to be only the list of files the session produced, which is the
 * wrong list the moment a reader wants a file the session did not touch. It
 * wears the same shell as the change review now — the ≡ brings the folder over
 * the pane, and a file picked from it is read here — and keeps the session's own
 * outputs as what it shows before anything is picked, because that list carries
 * the download and preview links and nothing else does.
 */
export default function WorkbenchFiles(props) {
  const context = useAppContext({ optional: true })
  const credential = getAuthToken()
  // Never put the credential in a React key. The epoch also invalidates the
  // browser if a credential changes while the backend, session and path match.
  const [auth, setAuth] = useState(() => ({ credential, epoch: 0 }))
  if (credential !== auth.credential) setAuth({ credential, epoch: auth.epoch + 1 })
  const scope = JSON.stringify([chatSendScope(context?.state), props.sessionId, props.workspacePath, auth.epoch])
  return <ScopedWorkbenchFiles key={scope} {...props} />
}

// Terminal, verified project outputs are a stable refresh signal, unlike live
// text/tool deltas or a new array identity on every transcript update.
function workspaceOutputRevision(artifacts, workspacePath) {
  const root = normalizeVerifiedLocalFilePath(workspacePath)
  if (!root) return ''
  const prefix = root.endsWith('/') ? root : root + '/'
  return JSON.stringify(artifacts.flatMap(file => {
    const target = normalizeVerifiedLocalFilePath(file.path)
    if (!file.verifiedLocalFile || !target.startsWith(prefix)) return []
    return [JSON.stringify([target, file.id, file.sourceTurnId || file.messageId, file.size])]
  }).sort())
}

function ScopedWorkbenchFiles({ artifacts, onOpenArtifact, t, workspacePath = '' }) {
  const workspaceRevision = useMemo(() => workspaceOutputRevision(artifacts, workspacePath), [artifacts, workspacePath])
  const [selectedKey, setSelectedKey] = useState('')
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const needle = query.trim().replaceAll('\\', '/').toLowerCase()
  const subsets = {
    all: artifacts, outputs: artifacts.filter(file => !file.userAttachment),
    sources: artifacts.filter(file => file.userAttachment), pending: artifacts.filter(file => file.verificationPending),
  }
  const visible = subsets[filter].filter(file => !needle || [file.filename, file.path, file.type].some(
    value => String(value || '').replaceAll('\\', '/').toLowerCase().includes(needle)))
  const [listOpen, setListOpen] = useState(false)
  const browseRef = useRef(null)
  // Unlike the narrow legacy drawer, the workspace browser covers this pane.
  // Remove only this covered content from the tab order/accessibility tree.
  const workspaceSearch = typeof onOpenArtifact === 'function'
  const covered = listOpen && workspaceSearch ? { inert: true, 'aria-hidden': true } : {}
  const [openPath, setOpenPath] = useState('')
  const [selectedPath, setSelectedPath] = useState('')
  const [openState, setOpenState] = useState(null)
  const requestRef = useRef(null)
  useEffect(() => () => requestRef.current?.abort(), [])
  const pickWorkspaceFile = async (path) => {
    setSelectedPath(path)
    setListOpen(false)
    if (typeof onOpenArtifact !== 'function') {
      setOpenPath(path)
      return
    }
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setOpenState({ loading: true, path })
    try {
      const artifact = await openWorkspaceFile({ workspacePath, path, signal: controller.signal })
      if (!controller.signal.aborted) {
        setOpenState(null)
        onOpenArtifact(artifact)
      }
    } catch (error) {
      if (!controller.signal.aborted) setOpenState({ error: error?.message || t('chatPreview.previewFailed'), path })
    }
  }
  const selectKey = (artifact) => String(artifact.id || artifact.url || artifact.filename || '')
  const groups = [
    { key: 'outputs', title: 'workbench.outputFiles', files: visible.filter((file) => !file.userAttachment) },
    { key: 'sources', title: 'workbench.sourceFiles', files: visible.filter((file) => file.userAttachment) },
  ]
  return (
    <section data-testid="workbench-files" data-artifact-surface="workbench-files" className="relative flex min-h-0 flex-1 flex-col">
      <div {...covered} className="flex h-10 shrink-0 items-center gap-2 border-b border-ink/10 px-2">
        {openPath && <button type="button" data-testid="workbench-back-to-results" onClick={() => setOpenPath('')}
          className="rounded-control p-1.5 text-ink-soft hover:bg-ink/5" title={t('workbench.outcome.back')} aria-label={t('workbench.outcome.back')}>
          <ArrowLeft size={16} aria-hidden="true" />
        </button>}
        {openPath
          ? <FileIdentity preview={{ path: openPath }} t={t} />
          : <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">{t('workbench.workspaceFiles')}</span>}
        <button
          type="button"
          data-testid="workbench-files-toggle" ref={browseRef}
          aria-pressed={listOpen}
          aria-label={t(listOpen ? 'diffReview.hideFiles' : 'diffReview.showFiles')}
          title={t(listOpen ? 'diffReview.hideFiles' : 'diffReview.showFiles')}
          onClick={() => setListOpen((open) => !open)}
          className="workbench-files-browse flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-control px-2 text-xs font-medium text-ink-soft hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
        >
          <FolderOpen className="h-4 w-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />
          <span className="truncate">{t(listOpen ? 'diffReview.hideFiles' : 'diffReview.showFiles')}</span>
        </button>
      </div>
      {openState?.loading && <p {...covered} role="status" className="px-3 py-2 text-xs text-ink-fade">{t('chatPreview.loadingFile')}</p>}
      {openState?.error && <div {...covered} role="alert" className="px-3 py-2 text-xs text-danger break-words">{openState.error} <button type="button" className="underline" onClick={() => pickWorkspaceFile(openState.path)}>{t('chatPreview.retryPreview')}</button></div>}
      {openPath ? (
        <div {...covered} className="min-h-0 flex-1 overflow-auto p-3" data-testid="workbench-file-content">
          <CurrentFileChange file={{ path: openPath }} t={t} />
        </div>
      ) : (
        <div {...covered} className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
      {artifacts.length > 0 && (
        <div className="mb-3 space-y-2">
          <label className="flex items-center gap-2 rounded-control border border-ink/10 px-2.5 text-ink-soft focus-within:border-accent/60">
            <Search size={14} aria-hidden="true" />
            <input type="search" value={query} onChange={event => setQuery(event.target.value)}
              aria-label={t('diffReview.filterListed')} placeholder={t('diffReview.filterListed')}
              className="min-w-0 flex-1 bg-transparent py-2 text-xs focus-visible:outline-none" />
          </label>
          <div className="flex flex-wrap gap-1">
            {Object.entries({ all: 'diffReview.allFiles', outputs: 'workbench.outputFiles', sources: 'workbench.sourceFiles', pending: 'diffReview.pendingFiles' })
              .filter(([key]) => key === filter || subsets[key].length)
              .map(([key, label]) => <button type="button" key={key} onClick={() => setFilter(key)}
                data-testid={`workbench-filter-${key}`} aria-pressed={filter === key}
                className={`inline-flex items-center gap-1 rounded-control px-2 py-1.5 text-xs ${filter === key ? 'bg-accent/10 font-medium text-accent-ink' : 'text-ink-soft hover:bg-ink/5'}`}>
                {t(label)} <span className="tabular-nums">{subsets[key].length}</span>
              </button>)}
          </div>
        </div>
      )}
      {visible.length === 0 ? (
        <div className="flex h-44 flex-col items-center justify-center gap-2 text-xs text-ink-fade">
          <Files className="h-7 w-7 opacity-30" aria-hidden="true" />
          {t(artifacts.length ? 'diffReview.nothingFound' : 'diffReview.noFiles')}
          {(query || filter !== 'all') && <button type="button" className="text-accent-ink" onClick={() => { setQuery(''); setFilter('all') }}>{t('diffReview.clear')}</button>}
        </div>
      ) : groups.filter((group) => group.files.length > 0).map((group) => (
        <section key={group.key} data-testid={`workbench-${group.key}`} className="mb-4">
          <h3 className="mb-1 px-1 text-xs font-semibold text-ink">{t(group.title)}</h3>
          {group.files.map((artifact) => (
            <FileRow
              key={artifact.id}
              artifact={artifact}
              selected={selectKey(artifact) === selectedKey}
              onSelect={() => setSelectedKey(selectKey(artifact))}
              onOpenArtifact={onOpenArtifact}
              t={t}
            />
          ))}
        </section>
      ))}
        </div>
      )}
      {listOpen && (
        <FileListOverlay
          onClose={() => setListOpen(false)}
          onPick={pickWorkspaceFile}
          rootPath={workspacePath}
          workspaceSearch={workspaceSearch}
          workspaceRevision={workspaceRevision}
          returnFocusRef={workspaceSearch ? browseRef : undefined}
          selectedPath={selectedPath}
          t={t}
        />
      )}
    </section>
  )
}
