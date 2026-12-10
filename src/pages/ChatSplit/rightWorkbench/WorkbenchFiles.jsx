import { useState } from 'react'
import { Download, Eye, Files, Menu } from 'lucide-react'
import { classifyDirectFile, withArtifactPreviewMode } from '../../../lib/directFilePreview.js'
import { withDownloadToken } from '../../../lib/jobClient.js'
import { getAuthToken } from '../../../lib/accountClient.js'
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

function ScopedWorkbenchFiles({ artifacts, onOpenArtifact, t, workspacePath = '' }) {
  const [selectedKey, setSelectedKey] = useState('')
  const [listOpen, setListOpen] = useState(false)
  const [openPath, setOpenPath] = useState('')
  const selectKey = (artifact) => String(artifact.id || artifact.url || artifact.filename || '')
  const groups = [
    { key: 'outputs', title: 'workbench.outputFiles', files: artifacts.filter((file) => !file.userAttachment) },
    { key: 'sources', title: 'workbench.sourceFiles', files: artifacts.filter((file) => file.userAttachment) },
  ]
  return (
    <section data-testid="workbench-files" data-artifact-surface="workbench-files" className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-ink/10 px-2">
        <button
          type="button"
          data-testid="workbench-files-toggle"
          aria-pressed={listOpen}
          aria-label={t(listOpen ? 'diffReview.hideFiles' : 'diffReview.showFiles')}
          title={t(listOpen ? 'diffReview.hideFiles' : 'diffReview.showFiles')}
          onClick={() => setListOpen((open) => !open)}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-ink-fade transition-colors hover:bg-ink/[0.06] hover:text-ink"
        >
          <Menu className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
        </button>
        {openPath
          ? <FileIdentity preview={{ path: openPath }} t={t} />
          : <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">{t('workbench.workspaceFiles')}</span>}
      </div>
      {openPath ? (
        <div className="min-h-0 flex-1 overflow-auto p-3" data-testid="workbench-file-content">
          <CurrentFileChange file={{ path: openPath }} t={t} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
      {artifacts.length === 0 ? (
        <div className="flex h-44 items-center justify-center text-ink-fade"><Files className="h-7 w-7 opacity-30" aria-hidden="true" /></div>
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
          onPick={(path) => { setOpenPath(path); setListOpen(false) }}
          rootPath={workspacePath}
          selectedPath={openPath}
          t={t}
        />
      )}
    </section>
  )
}
