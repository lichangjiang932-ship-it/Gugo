import {
  ArrowUp,
  Check,
  ChevronRight,
  Download,
  FileText,
  Folder,
  FolderRoot,
  HardDrive,
  Home,
  Monitor,
  RefreshCw,
} from 'lucide-react'
import { Spinner as LoaderCircle } from './ui/LoadingState.jsx'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { browseLocalDirectoriesApi } from '../lib/localFileAccessClient.js'

const COMPUTER_ROOT_TOKEN = '__THIS_PC__'

function formatModifiedAt(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function buildBreadcrumbs(currentPath) {
  const raw = String(currentPath || '').trim()
  if (!raw) return []
  const driveMatch = raw.match(/^([a-zA-Z]:)[\\/]?/u)
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase()
    const rest = raw.slice(driveMatch[0].length).split(/[\\/]+/u).filter(Boolean)
    const crumbs = [{ label: drive, path: `${drive}\\`, isDrive: true }]
    let acc = `${drive}\\`
    for (const part of rest) {
      acc = acc.endsWith('\\') ? `${acc}${part}` : `${acc}\\${part}`
      crumbs.push({ label: part, path: acc, isDrive: false })
    }
    return crumbs
  }
  const parts = raw.split('/').filter(Boolean)
  const crumbs = [{ label: '/', path: '/', isDrive: true }]
  let acc = ''
  for (const part of parts) {
    acc += `/${part}`
    crumbs.push({ label: part, path: acc, isDrive: false })
  }
  return crumbs
}

function sameNormalizedPath(left, right) {
  const clean = (value) => String(value || '').trim().replace(/[\\/]+$/u, '').toLowerCase()
  return Boolean(clean(left)) && clean(left) === clean(right)
}

function quickAccessMeta(kind, t) {
  if (kind === 'desktop') return { label: t('taskSteering.directoryBrowserDesktop'), Icon: Monitor }
  if (kind === 'documents') return { label: t('taskSteering.directoryBrowserDocuments'), Icon: FileText }
  if (kind === 'downloads') return { label: t('taskSteering.directoryBrowserDownloads'), Icon: Download }
  return { label: t('taskSteering.directoryBrowserHome'), Icon: Home }
}

export default function InlineDirectoryBrowser({
  initialPath = '',
  onSelect,
  onCancel,
  t,
  browseDirectories = browseLocalDirectoriesApi,
  neutral = false,
}) {
  const [directory, setDirectory] = useState(null)
  const [path, setPath] = useState(String(initialPath || ''))
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const openDirectory = useCallback(async (nextPath = '') => {
    setLoading(true)
    setError('')
    try {
      const result = await browseDirectories(String(nextPath || ''))
      const next = result?.directory || result
      if (!next || (!next.currentPath && !next.isComputerRoot)) {
        throw new Error(t('taskSteering.directoryBrowserLoadFailed'))
      }
      setDirectory(next)
      setPath(next.isComputerRoot ? '' : next.currentPath)
    } catch (cause) {
      setError(cause?.message || t('taskSteering.directoryBrowserLoadFailed'))
    } finally {
      setLoading(false)
    }
  }, [browseDirectories, t])

  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (active) void openDirectory(initialPath)
    })
    return () => { active = false }
  }, [initialPath, openDirectory])

  const breadcrumbs = useMemo(() => buildBreadcrumbs(directory?.currentPath), [directory?.currentPath])
  const drives = Array.isArray(directory?.drives) ? directory.drives : []
  const quickAccess = Array.isArray(directory?.quickAccess) ? directory.quickAccess : []
  const entries = Array.isArray(directory?.entries) ? directory.entries : []
  const isComputerRoot = directory?.isComputerRoot === true
  const currentDriveRoot = breadcrumbs[0]?.path || ''

  return (
    <div
      className={`mt-2 overflow-hidden rounded-lg border bg-paper text-left shadow-sm ${neutral ? 'border-ink/15' : 'border-accent/25'}`}
      data-testid="inline-directory-browser"
    >
      {/* Explorer address bar & navigation controls */}
      <div className="flex flex-col gap-2 border-b border-ink/10 bg-paper-2/50 p-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void openDirectory(directory?.parentPath)}
            disabled={loading || !directory?.parentPath}
            title={t('taskSteering.directoryBrowserParent')}
            aria-label={t('taskSteering.directoryBrowserParent')}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-ink/12 bg-paper text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink disabled:opacity-40"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void openDirectory(isComputerRoot ? COMPUTER_ROOT_TOKEN : (directory?.currentPath || path))}
            disabled={loading}
            title={t('taskSteering.directoryBrowserOpen')}
            aria-label={t('taskSteering.directoryBrowserOpen')}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-ink/12 bg-paper text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink disabled:opacity-40"
          >
            {loading ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </button>
          <div
            className="flex h-8 min-w-0 flex-1 items-center gap-0.5 overflow-x-auto rounded-md border border-ink/12 bg-paper px-2 text-xs text-ink-soft"
            data-testid="directory-breadcrumbs"
          >
            <button
              type="button"
              onClick={() => void openDirectory(COMPUTER_ROOT_TOKEN)}
              disabled={loading}
              className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-ink/[0.05] hover:text-ink ${isComputerRoot ? 'font-medium text-ink' : ''}`}
            >
              <Monitor className="h-3.5 w-3.5 text-ink-fade" aria-hidden="true" />
              {t('taskSteering.directoryBrowserThisPc')}
            </button>
            {breadcrumbs.map((crumb, index) => (
              <span key={crumb.path} className="inline-flex shrink-0 items-center gap-0.5">
                <ChevronRight className="h-3 w-3 text-ink-fade" aria-hidden="true" />
                <button
                  type="button"
                  onClick={() => void openDirectory(crumb.path)}
                  disabled={loading}
                  className={`max-w-[160px] truncate rounded px-1.5 py-0.5 transition-colors hover:bg-ink/[0.05] hover:text-ink ${index === breadcrumbs.length - 1 ? 'font-medium text-ink' : ''}`}
                  title={crumb.path}
                >
                  {crumb.isDrive && /^[A-Z]:$/u.test(crumb.label)
                    ? `${t('taskSteering.directoryBrowserLocalDisk')} (${crumb.label})`
                    : crumb.label}
                </button>
              </span>
            ))}
          </div>
        </div>

        <div className="flex gap-1.5">
          <input
            value={path}
            onChange={(event) => setPath(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && path.trim() && !loading) void openDirectory(path)
            }}
            placeholder={t('taskSteering.directoryBrowserPath')}
            aria-label={t('taskSteering.directoryBrowserPath')}
            className={`h-8 min-w-0 flex-1 rounded-md border border-ink/12 bg-paper px-2.5 font-mono text-xs text-ink outline-none ${neutral ? 'focus:border-ink/35' : 'focus:border-accent/50'}`}
          />
          <button
            type="button"
            onClick={() => void openDirectory(path)}
            disabled={loading || !path.trim()}
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md border border-ink/12 bg-paper px-3 text-xs text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink disabled:opacity-50"
          >
            {t('taskSteering.directoryBrowserOpen')}
          </button>
        </div>
      </div>

      {/* Two-pane Windows Explorer body: sidebar (Quick Access + This PC / Drives) + folder list */}
      <div className="grid grid-cols-1 divide-y divide-ink/10 sm:grid-cols-[164px_1fr] sm:divide-x sm:divide-y-0">
        <nav
          aria-label={t('taskSteering.directoryBrowserThisPc')}
          className="max-h-64 space-y-2 overflow-y-auto bg-paper-2/30 p-2 text-xs"
          data-testid="directory-explorer-sidebar"
        >
          {(quickAccess.length > 0 || directory?.projectDirectory) && (
            <div className="space-y-0.5">
              <div className="px-1.5 pb-0.5 text-xs font-medium text-ink-fade">
                {t('taskSteering.directoryBrowserQuickAccess')}
              </div>
              {quickAccess.map((item) => {
                const { label, Icon } = quickAccessMeta(item.kind, t)
                const active = sameNormalizedPath(directory?.currentPath, item.path)
                return (
                  <button
                    key={item.path}
                    type="button"
                    onClick={() => void openDirectory(item.path)}
                    disabled={loading}
                    title={item.path}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${active ? 'bg-ink/[0.08] font-medium text-ink' : 'text-ink-soft hover:bg-ink/[0.04] hover:text-ink'}`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0 text-ink-fade" aria-hidden="true" />
                    <span className="truncate">{label}</span>
                  </button>
                )
              })}
              {directory?.projectDirectory && (
                <button
                  type="button"
                  onClick={() => void openDirectory(directory.projectDirectory)}
                  disabled={loading}
                  title={directory.projectDirectory}
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${sameNormalizedPath(directory?.currentPath, directory.projectDirectory) ? 'bg-ink/[0.08] font-medium text-ink' : 'text-ink-soft hover:bg-ink/[0.04] hover:text-ink'}`}
                >
                  <FolderRoot className="h-3.5 w-3.5 shrink-0 text-ink-fade" aria-hidden="true" />
                  <span className="truncate">{t('taskSteering.directoryBrowserProject')}</span>
                </button>
              )}
              {directory?.defaultOutputDirectory && directory.defaultOutputDirectory !== directory.projectDirectory && (
                <button
                  type="button"
                  onClick={() => void openDirectory(directory.defaultOutputDirectory)}
                  disabled={loading}
                  title={directory.defaultOutputDirectory}
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${sameNormalizedPath(directory?.currentPath, directory.defaultOutputDirectory) ? 'bg-ink/[0.08] font-medium text-ink' : 'text-ink-soft hover:bg-ink/[0.04] hover:text-ink'}`}
                >
                  <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                  <span className="truncate">{t('taskSteering.directoryBrowserDefault')}</span>
                </button>
              )}
            </div>
          )}

          {drives.length > 0 && (
            <div className="space-y-0.5 border-t border-ink/8 pt-2">
              <button
                type="button"
                onClick={() => void openDirectory(COMPUTER_ROOT_TOKEN)}
                disabled={loading}
                className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs font-medium transition-colors ${isComputerRoot ? 'bg-ink/[0.08] text-ink' : 'text-ink-fade hover:bg-ink/[0.04] hover:text-ink'}`}
                data-testid="directory-this-pc"
              >
                <Monitor className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{t('taskSteering.directoryBrowserThisPc')}</span>
              </button>
              {drives.map((drive) => {
                const active = !isComputerRoot && sameNormalizedPath(currentDriveRoot, drive.path)
                const label = /^[A-Z]:$/iu.test(drive.name)
                  ? `${t('taskSteering.directoryBrowserLocalDisk')} (${drive.name.toUpperCase()})`
                  : drive.name
                return (
                  <button
                    key={drive.path}
                    type="button"
                    onClick={() => void openDirectory(drive.path)}
                    disabled={loading}
                    title={drive.path}
                    data-testid="directory-drive-button"
                    data-drive={drive.name}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${active ? 'bg-ink/[0.08] font-medium text-ink' : 'text-ink-soft hover:bg-ink/[0.04] hover:text-ink'}`}
                  >
                    <HardDrive className="h-3.5 w-3.5 shrink-0 text-ink-fade" aria-hidden="true" />
                    <span className="truncate">{label}</span>
                  </button>
                )
              })}
            </div>
          )}
        </nav>

        <div className="flex min-w-0 flex-col">
          <div className="grid grid-cols-[1fr_auto_auto] gap-3 border-b border-ink/8 bg-paper-2/30 px-3 py-1.5 text-xs font-medium text-ink-fade">
            <span>{t('taskSteering.directoryBrowserColName')}</span>
            <span className="hidden w-28 text-right sm:inline">{t('taskSteering.directoryBrowserColModified')}</span>
            <span className="hidden w-14 text-right sm:inline">{t('taskSteering.directoryBrowserColType')}</span>
          </div>
          <div className="max-h-60 min-h-[168px] overflow-y-auto" role="list">
            {!loading && entries.map((entry) => {
              const isDrive = entry.isDrive === true
              const displayName = isDrive && /^[A-Z]:$/iu.test(entry.name)
                ? `${t('taskSteering.directoryBrowserLocalDisk')} (${entry.name.toUpperCase()})`
                : entry.name
              return (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => void openDirectory(entry.path)}
                  className={`grid w-full grid-cols-[1fr_auto_auto] items-center gap-3 border-b border-ink/5 px-3 py-2 text-left text-xs text-ink-soft last:border-b-0 hover:text-ink ${neutral ? 'hover:bg-ink/[0.04]' : 'hover:bg-accent/5'}`}
                  role="listitem"
                  title={entry.path}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {isDrive
                      ? <HardDrive className="h-4 w-4 shrink-0 text-ink-fade" aria-hidden="true" />
                      : <Folder className="h-4 w-4 shrink-0 fill-amber-400/80 text-amber-500" aria-hidden="true" />}
                    <span className="truncate text-ink">{displayName}</span>
                  </span>
                  <span className="hidden w-28 text-right font-mono text-xs text-ink-fade sm:inline">
                    {formatModifiedAt(entry.modifiedAt)}
                  </span>
                  <span className="hidden w-14 text-right text-xs text-ink-fade sm:inline">
                    {t(isDrive ? 'taskSteering.directoryBrowserDriveType' : 'taskSteering.directoryBrowserFolderType')}
                  </span>
                </button>
              )
            })}
            {!loading && !error && entries.length === 0 && (
              <p className="px-3 py-8 text-center text-xs text-ink-fade">{t('taskSteering.directoryBrowserEmpty')}</p>
            )}
            {loading && (
              <div className="flex items-center justify-center gap-2 px-3 py-8 text-xs text-ink-fade">
                <LoaderCircle className="h-4 w-4 animate-spin" />
                {t('taskSteering.directoryBrowserLoading')}
              </div>
            )}
          </div>
        </div>
      </div>

      {error && <p className="border-t border-danger/20 bg-danger/5 px-3 py-2 text-xs text-danger" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink/10 bg-paper-2/40 px-3 py-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-fade" title={directory?.currentPath || ''}>
          {isComputerRoot
            ? t('taskSteering.directoryBrowserItemCount', { count: entries.length })
            : (directory?.currentPath || path.trim() || '')}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          {onCancel && (
            <button type="button" onClick={onCancel} className="h-8 rounded-md border border-ink/15 bg-paper px-3 text-xs text-ink-soft hover:text-ink">
              {t('common.cancel')}
            </button>
          )}
          <button
            type="button"
            onClick={() => onSelect?.(directory?.currentPath || path.trim())}
            disabled={loading || isComputerRoot || !(directory?.currentPath || path.trim())}
            className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs disabled:opacity-50 ${neutral ? 'bg-ink text-paper hover:bg-ink-soft' : 'bg-accent text-white'}`}
          >
            <Check className="h-3.5 w-3.5" />
            {t('taskSteering.directoryBrowserSelectCurrent')}
          </button>
        </div>
      </div>
    </div>
  )
}
