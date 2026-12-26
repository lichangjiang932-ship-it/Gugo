import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Globe, Search } from 'lucide-react'
import { WORKBENCH_TOOLS, shortcutLabelFor } from '../../../lib/workbenchShortcuts.js'
import { isLocalWorkbenchPath, resolveBrowserInput } from '../../../lib/browserUrlPolicy.js'
import { classifyDirectFile } from '../../../lib/directFilePreview.js'
import { fileTypeFamily } from '../../../lib/fileTypeFamily.js'
import { searchWorkspaceFiles, openWorkspaceFile } from '../../../lib/workspaceFileClient.js'
import FileTypeGlyph from '../../../components/FileTypeGlyph.jsx'
import FileNameLabel from '../../../components/FileNameLabel.jsx'
import { workspaceRelativePath } from '../../../lib/sessionChanges.js'
import { TOOL_GLYPHS } from './workbenchToolGlyphs.js'
import './workbenchChrome.css'

const HOME_TOOLS = ['browser', 'terminal', 'files']
// Explicit addresses always navigate. File-like input stays in the authorized
// workspace, even if the browser would accept the extension as a domain.
function destination(query) {
  const value = query.trim()
  const resolved = resolveBrowserInput(value)
  if (/^https?:\/\//i.test(value)) return resolved.kind === 'url' ? resolved : { kind: 'refused', url: '' }
  if (isLocalWorkbenchPath(value) || value.includes('\\')) return { kind: 'file', url: '' }
  if (resolved.kind === 'refused') return resolved
  if (resolved.kind === 'url' && (/^localhost(?:[:/?#]|$)/i.test(value)
    || /^\[::1\]/.test(value) || /^\d{1,3}(?:\.\d{1,3}){3}(?:[:/?#]|$)/.test(value)
    || /^[^/]+\.[^/]+\//.test(value) || /^[^/]+:\d+(?:[/?#]|$)/.test(value))) return resolved
  const local = value.startsWith('.') || value.includes('/')
    || (value.includes('.') && fileTypeFamily(value))
    || classifyDirectFile({ filename: value }) !== 'unsupported'
    || /\.(?:zip|rar|7z|tar|gz|exe|bin|db|sqlite|bak|lock|pem|key)$/i.test(value)
  if (local) return { kind: 'file', url: '' }
  if (resolved.kind === 'url') return { ...resolved, kind: 'domain' }
  return resolved
}

function fileQuery(value) {
  if (!/^file:\/\//i.test(value)) return value
  try {
    const url = new URL(value)
    if (url.hostname) return value
    return decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, '')
  } catch {
    return value
  }
}

function useFileSearch(query, workspacePath) {
  const needle = query.trim()
  const [result, setResult] = useState(null)
  useEffect(() => {
    if (!needle || !workspacePath) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void searchWorkspaceFiles({ workspacePath, query: needle, signal: controller.signal }).then(
        data => { if (!controller.signal.aborted) setResult({ needle, workspacePath, data }) },
        error => { if (!controller.signal.aborted) setResult({ needle, workspacePath, error: String(error?.message || '') }) },
      )
    }, 180)
    return () => { clearTimeout(timer); controller.abort() }
  }, [needle, workspacePath])
  return result?.needle === needle && result.workspacePath === workspacePath ? result : null
}

// Location labels use only known file metadata. Never mistake a download URL,
// credential-bearing URI or traversal-like text for a workspace directory.
function displayPathText(value) {
  const path = String(value || '').replaceAll('\\', '/').trim()
  if (!path || (/[?#]/u.test(path) || Array.from(path).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) || path.split('/').includes('..')
    || (/^[a-z][a-z\d+.-]*:/iu.test(path) && !/^[a-z]:\//iu.test(path))
    || /^\/(?:api|__local-file-reference__)\//iu.test(path)) return ''
  return path
}

function relativeDisplayPath(value) {
  const path = displayPathText(value)
  return /^(?:\/|[a-z]:)/iu.test(path) ? '' : path.replace(/^\.\/+/u, '')
}

function recentLocation(file, workspacePath) {
  const path = displayPathText(file?.path)
  const relative = relativeDisplayPath(file?.relativePath)
    || relativeDisplayPath(workspaceRelativePath(path, workspacePath))
  if (relative) {
    const slash = relative.lastIndexOf('/')
    return { title: path || relative, location: slash < 0 ? '.' : relative.slice(0, slash) }
  }
  // Files outside the current workspace keep the last directory only as a
  // hint, rather than exposing an unrelated absolute path in every row.
  const folder = path.split('/').filter(Boolean).at(-2)
  return { title: path, location: folder && !/^[a-z]:$/iu.test(folder) ? '…/' + folder : '' }
}

function LocationLabel({ location, testId }) {
  const slash = location.lastIndexOf('/')
  return <span data-testid={testId} title={location} className="workbench-location text-meta text-ink-fade">
    {slash < 0 ? <span className="truncate">{location}</span> : <>
      <span className="min-w-0 truncate">{location.slice(0, slash + 1)}</span>
      <span className="workbench-location-tail truncate">{location.slice(slash + 1)}</span>
    </>}
  </span>
}

function RecentFileRow({ file, workspacePath, filename, type, testId, onClick, t }) {
  const name = filename || file?.filename || t('workbench.untitledArtifact')
  const { title, location: rawLocation } = recentLocation(file, workspacePath)
  const location = rawLocation === '.' ? t('workbench.workspaceRoot') : rawLocation
  return <button type="button" data-testid={testId} title={title || name}
    aria-label={location ? name + ' · ' + location : name} onClick={onClick}
    className="workbench-recent-row flex min-h-10 w-full min-w-0 items-center gap-2.5 rounded-control px-2 py-1.5 text-left hover:bg-ink/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/40">
    <span className="workbench-recent-glyph flex h-7 w-7 shrink-0 items-center justify-center rounded-md">
      <FileTypeGlyph name={name} type={type || file?.type} size={18} />
    </span>
    <span className="min-w-0 flex-1">
      <FileNameLabel value={name} className="text-xs font-medium text-ink" />
      {location && <LocationLabel location={location} testId="workbench-recent-location" />}
    </span>
  </button>
}

function RecentFiles({ artifacts, openTabs, onActivate, onOpenArtifact, workspacePath, t }) {
  const open = openTabs.filter(tab => tab.kind !== 'tool' && tab.artifact).slice(-5).reverse()
  const known = new Set(open.map(tab => tab.artifact?.directFile?.id).filter(Boolean))
  const recommended = artifacts.filter(file => !known.has(file.id)).slice(0, Math.max(0, 5 - open.length))
  if (!open.length && !recommended.length) return null
  return <div className="mt-5">
    <h3 className="mb-1.5 flex items-center gap-2 px-2 text-xs font-semibold text-ink-soft">{t('workbench.recommended')}</h3>
    <div className="space-y-0.5">
      {open.map(tab => <RecentFileRow key={tab.id} testId="workbench-recent-file"
        file={tab.artifact?.directFile || tab.artifact?.preview} workspacePath={workspacePath}
        filename={tab.preview?.filename} type={tab.preview?.type} t={t} onClick={() => onActivate?.(tab.id)} />)}
      {recommended.map(file => <RecentFileRow key={file.id || file.url} testId="workbench-recommended-file"
        file={file} workspacePath={workspacePath} t={t}
        onClick={() => onOpenArtifact?.(file.previewArtifact || { messageId: file.messageId || '', content: '', preview: null, directFile: file })} />)}
    </div>
  </div>
}

function LauncherGlyph({ icon: Icon }) {
  return Icon ? <Icon className="h-[1.125rem] w-[1.125rem] shrink-0 text-ink-soft group-hover:text-ink" strokeWidth={1.7} aria-hidden="true" /> : null
}

export default function WorkbenchEntry({ contributedTabs = [], onTabChange, onOpenArtifact, onActivateResource,
  resourceTabs = [], artifacts = [], workspacePath = '', t }) {
  const [query, setQuery] = useState('')
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  const openRequest = useRef(null)
  const [selected, setSelected] = useState(-1)
  const target = destination(query)
  const searchFiles = ['search', 'file', 'domain'].includes(target.kind)
  const needle = fileQuery(query.trim())
  const result = useFileSearch(searchFiles ? needle : '', workspacePath)
  const matches = result?.data?.items || []
  const file = matches[selected] || (target.kind === 'file' ? matches[0] : null)
  const openWeb = () => {
    openRequest.current?.abort()
    onTabChange?.('browser', { url: target.url })
  }
  const submitLabel = t(!file && target.kind === 'search' ? 'workbench.searchWeb' : 'workbench.openResource')
  useEffect(() => () => openRequest.current?.abort(), [workspacePath])

  const openFile = async path => {
    openRequest.current?.abort()
    const controller = new AbortController()
    openRequest.current = controller
    setOpening(true)
    setError('')
    try {
      const signal = controller.signal
      let selectedPath = path
      if (!selectedPath) {
        // Enter can arrive before the debounced suggestions. Resolve the same
        // query before sending an ambiguous filename to the browser.
        const data = result?.data || await searchWorkspaceFiles({ workspacePath, query: needle, signal })
        if (signal.aborted) return
        const exact = data.items.find(item => item.name?.toLowerCase() === needle.toLowerCase())
        selectedPath = (target.kind === 'file' ? data.items[0] : exact)?.path
        if (!selectedPath) {
          if (target.url && !data.truncated) openWeb()
          return
        }
      }
      const artifact = await openWorkspaceFile({ workspacePath, path: selectedPath, signal })
      if (!signal.aborted) onOpenArtifact?.(artifact)
    } catch (problem) {
      if (!controller.signal.aborted) setError(problem?.message || t('workbench.fileOpenFailed'))
    } finally {
      if (openRequest.current === controller) {
        openRequest.current = null
        setOpening(false)
      }
    }
  }
  const submit = event => {
    event.preventDefault()
    if (!query.trim() || opening) return
    if (file || (workspacePath && ['file', 'domain'].includes(target.kind))) void openFile(file?.path)
    else if (target.url) openWeb()
  }
  const changeQuery = value => {
    openRequest.current?.abort()
    setOpening(false)
    setSelected(-1)
    setQuery(value)
    setError('')
  }
  const handleKeys = event => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      changeQuery('')
    } else if (matches.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault()
      const next = event.key === 'ArrowDown' ? Math.min(matches.length - 1, selected + 1) : Math.max(-1, selected - 1)
      setSelected(next)
      document.getElementById('workbench-match-' + next)?.scrollIntoView?.({ block: 'nearest' })
    }
  }
  return (
    <section className="workbench-launcher flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-6" data-testid="workbench-entry">
      <div className="workbench-launcher-inner mx-auto w-full max-w-[560px] shrink-0">
        <form onSubmit={submit} className="workbench-launcher-search flex h-10 w-full min-w-0 items-center gap-2 rounded-lg border border-ink/10 bg-surface px-3 focus-within:border-ink/35 focus-within:ring-1 focus-within:ring-focus/20">
          {['url', 'domain'].includes(target.kind) ? <Globe className="h-4 w-4 shrink-0 text-ink-fade" aria-hidden="true" /> : <Search className="h-4 w-4 shrink-0 text-ink-fade" aria-hidden="true" />}
          <input type="search" data-testid="workbench-search-input" aria-label={t('workbench.searchFilesOrUrl')}
            placeholder={t('workbench.searchFilesOrUrl')} spellCheck={false} autoComplete="off"
            value={query} onChange={event => changeQuery(event.target.value)} onKeyDown={handleKeys}
            aria-activedescendant={matches[selected] ? 'workbench-match-' + selected : undefined}
            className="workbench-search-input min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-ink-fade" />
          <button type="submit" data-testid="workbench-search-open" disabled={opening || (!target.url && !(workspacePath && target.kind === 'file'))}
            aria-label={submitLabel} title={submitLabel}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-control bg-accent text-accent-contrast disabled:bg-transparent disabled:text-ink-fade/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40">
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
        </form>
        {error && <p role="alert" className="mt-2 break-words text-xs text-danger">{error}</p>}
        {target.kind === 'refused' && !error && <p role="alert" className="mt-2 text-xs text-danger">{t('workbench.browserInvalid')}</p>}
        {searchFiles ? (
          <div className="mt-3 max-h-[45vh] overflow-y-auto">
            {target.url && <button type="button" onClick={openWeb} data-testid="workbench-search-web"
              className="mb-1 flex w-full items-center gap-2 rounded-control px-2 py-2 text-left text-sm text-accent-ink hover:bg-ink/5">
              <Globe className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{target.kind === 'domain' ? target.url : t('workbench.searchWebQuery', { query: query.trim() })}</span>
            </button>}
            {!workspacePath ? target.kind === 'file' && <p role="status" className="text-xs text-ink-fade">{t('workbench.searchNeedsWorkspace')}</p>
              : !result ? <p role="status" className="text-xs text-ink-fade">{t('workbench.searchingFiles')}</p>
                : result.error !== undefined ? <p role="alert" className="break-words text-xs text-danger">{result.error || t('workbench.fileOpenFailed')}</p>
                  : !matches.length ? target.kind === 'file' && <p role="status" className="text-xs text-ink-fade">{t('workbench.noSearchFiles')}</p>
                    : matches.map((file, index) => <button key={file.path} id={'workbench-match-' + index} aria-current={selected === index || undefined} type="button" data-testid="workbench-search-result" data-path={file.path} title={file.relativePath || file.path}
                      onClick={() => void openFile(file.path)} disabled={opening}
                      className="flex w-full min-w-0 items-center gap-2 rounded-control px-2 py-2 text-left text-xs text-ink-soft hover:bg-ink/5 aria-current:bg-ink/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40">
                      <FileTypeGlyph name={file.name} size={16} />
                      <FileNameLabel value={file.relativePath || file.path} className="min-w-0 flex-1" />
                    </button>)}
            {result?.data?.truncated && <p className="mt-2 text-xs text-ink-fade">{t('workbench.searchLimited')}</p>}
          </div>
        ) : (
          <>
            <div className="workbench-launcher-tools mt-3">
              {HOME_TOOLS.map(id => {
                const tool = WORKBENCH_TOOLS.find(item => item.id === id)
                const shortcut = shortcutLabelFor(tool)
                return <button key={id} type="button" data-testid="workbench-entry-row" data-tool={id}
                  onClick={() => onTabChange?.(id)} title={shortcut}
                  className="workbench-launcher-tool group flex min-w-0 items-center rounded-lg bg-ink/[0.035] text-xs text-ink hover:bg-ink/[0.065] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/40">
                  <LauncherGlyph icon={TOOL_GLYPHS[id]} />
                  <span className="workbench-launcher-tool-label min-w-0 truncate font-medium">{t(tool.labelKey)}</span>
                  {shortcut && <kbd data-testid="workbench-entry-shortcut" className="shrink-0 whitespace-nowrap text-meta text-ink-fade">{shortcut}</kbd>}
                </button>
              })}
            </div>
            <RecentFiles artifacts={artifacts} openTabs={resourceTabs} onActivate={onActivateResource} onOpenArtifact={onOpenArtifact} workspacePath={workspacePath} t={t} />
            {contributedTabs.map(item => <button key={item.key} type="button" data-testid={`workbench-tool-${item.tabId}`}
              onClick={() => onTabChange?.(item.tabId)} className="group mt-2 flex w-full items-center gap-2 rounded-control px-2 py-2 text-xs text-ink-soft hover:bg-ink/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/40">
              <LauncherGlyph icon={item.icon} />{item.labelKey ? t(item.labelKey) : item.label}
            </button>)}
          </>
        )}
      </div>
    </section>
  )
}
