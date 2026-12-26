import RequestChangesIcon from './RequestChangesIcon.jsx'
import { useEffect, useRef, useState } from 'react'
import useAnnotationShortcut from './useAnnotationShortcut.js'
import Segmented from '../../../components/ui/Segmented.jsx'
import {
  Check,
  Code,
  ArrowLeft,
  Copy,
  Download,
  Eye,
  Maximize2,
  Minimize2,
  Presentation,
  Sparkles,
  X,
} from 'lucide-react'
import { getArtifactToolbarActions } from './artifactToolbar.js'
import { copyTextToClipboard } from '../../../lib/clipboard.js'
import { canViewDirectFileSource } from '../../../lib/directFileSource.js'
import FileIdentity from './FileIdentity.jsx'
import FileActions from './FileActions.jsx'
import FileTypeGlyph from '../../../components/FileTypeGlyph.jsx'
import FileNameLabel from '../../../components/FileNameLabel.jsx'
import { classifyDirectFile } from '../../../lib/directFilePreview.js'
import { ZoomControl } from './PreviewZoom.jsx'
import { ZOOMABLE_KINDS } from './previewZoomState.js'

export function ArtifactIcon({ type, filename = '' }) {
  return <FileTypeGlyph type={type} name={filename} size={16} />
}

export function PreviewHeader({ tabs, activeId, maximized, focused = false, setMaximized, onSelectTab, onCloseTab, onClose, t }) {
  const activeTabRef = useRef(null)
  useEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeId])

  const handleTabKeyDown = (event, index) => {
    let nextIndex = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    if (event.key === 'Home') nextIndex = 0
    if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    if (nextIndex === index) return
    onSelectTab(tabs[nextIndex].id)
    const buttons = event.currentTarget.closest('[role="tablist"]')?.querySelectorAll('[role="tab"]')
    buttons?.[nextIndex]?.focus()
  }

  return (
    <div data-testid="preview-header" className="chat-preview-tabbar flex h-10 shrink-0 items-center gap-1.5 border-b border-ink/10 bg-paper px-2.5">
      {focused && <button type="button" data-testid="preview-back-to-chat" onClick={onClose} aria-label={t('chatPreview.backToChat')} title={t('chatPreview.backToChat')} className="chat-preview-back-button inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-ink-soft outline-none hover:bg-paper-2 focus-visible:ring-2 focus-visible:ring-ink/25">
        <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="chat-preview-back-label">{t('chatPreview.backToChat')}</span>
      </button>}
      <div role="tablist" aria-label={t('chatPreview.openTabs')} className="chat-preview-tabs flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto py-1">
        {tabs.map((tab, index) => {
          const active = tab.id === activeId
          return (
            <div
              key={tab.id}
              data-testid="preview-tab-item"
              className={`chat-preview-tab-item flex h-[30px] min-w-0 flex-none items-center rounded-md border transition-colors ${active ? 'chat-preview-active-tab border-ink/10 bg-ink/[0.055] text-ink' : 'border-transparent text-ink-fade hover:bg-ink/[0.035] hover:text-ink'}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                aria-label={tab.preview.filename}
                tabIndex={active ? 0 : -1}
                ref={active ? activeTabRef : null}
                data-testid="preview-tab"
                onClick={() => onSelectTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-l-md pl-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ink/25"
                title={tab.preview.filename}
              >
                <span className={`shrink-0 ${active ? 'text-ink-soft' : 'text-ink-fade'}`}><ArtifactIcon type={tab.preview.type} filename={tab.preview.filename} /></span>
                <FileNameLabel value={tab.preview.filename} className="flex-1 text-xs font-medium" />
              </button>
              <button
                type="button"
                data-testid="preview-tab-close"
                onClick={(event) => { event.stopPropagation(); onCloseTab(tab.id) }}
                aria-label={t('chatPreview.closeTab', { filename: tab.preview.filename })}
                title={t('chatPreview.closeTab', { filename: tab.preview.filename })}
                className="mr-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-fade outline-none transition-colors hover:bg-ink/[0.065] hover:text-ink focus-visible:ring-2 focus-visible:ring-ink/25"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )
        })}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        <button type="button" onClick={() => setMaximized((value) => !value)} aria-pressed={maximized} aria-label={t(maximized ? 'chatPreview.restore' : 'chatPreview.maximize')} className="chat-preview-maximize-toggle flex h-8 w-8 items-center justify-center rounded-md text-ink-fade outline-none transition-colors hover:bg-paper-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-ink/25" title={t(maximized ? 'chatPreview.restore' : 'chatPreview.maximize')}>
          {maximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
        </button>
        <button type="button" data-testid="preview-close" onClick={onClose} aria-label={t('chatPreview.close')} className="flex h-10 w-10 items-center justify-center rounded-md text-ink-soft outline-none transition-colors hover:bg-paper-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-ink/25" title={t('chatPreview.close')}>
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}

export function PreviewToolbar({ preview, content, view, setView, exports, annotateOpen = false, onToggleAnnotate = null, t }) {
  const actions = getArtifactToolbarActions(preview)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef(null)
  useEffect(() => () => { if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current) }, [])
  const handleCopy = () => {
    void copyTextToClipboard(content).then(() => {
      setCopied(true)
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
    }).catch(() => {})
  }
  const downloadLabel = exports.downloading
    ? (exports.premiumProgress ? t('chatPreview.generating', { progress: exports.premiumProgress }) : t('chatPreview.generatingShort'))
    : t(actions.downloadLabelKey)

  return (
    <div data-testid="preview-command-bar" className="chat-preview-toolbar flex min-h-11 shrink-0 items-center gap-3 border-b border-ink/10 bg-paper px-3 py-1.5">
      <FileIdentity preview={preview} t={t} />
      <div className="chat-preview-toolbar-actions ml-auto flex shrink-0 items-center gap-1.5">
        <RequestChangesButton open={annotateOpen} onToggle={onToggleAnnotate} t={t} />
        {actions.canToggleView && (
          <FileViewToggle view={view} setView={setView} t={t} />
        )}
        {actions.canCopy && (
          <ActionButton
            onClick={handleCopy}
            icon={copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
            label={copied ? t('chatMessages.copied') : t('chatPreview.copy')}
            compact
          />
        )}
        {actions.canExportEditablePptx && (
          <ActionButton onClick={exports.handleEditablePptxDownload} disabled={exports.premiumExporting || exports.downloading} icon={<Sparkles className="h-3.5 w-3.5" />} label={exports.premiumExporting ? t('chatPreview.exporting', { progress: exports.premiumProgress }) : t('chatPreview.editable')} compact />
        )}
        {actions.canConvertToPptx && (
          <ActionButton onClick={exports.handleHtmlToPptx} disabled={exports.premiumExporting || exports.downloading} icon={<Presentation className="h-3.5 w-3.5" />} label={exports.premiumExporting ? t('chatPreview.converting', { progress: exports.premiumProgress }) : t('chatPreview.convertPptx')} compact />
        )}
        {actions.canDownload && (
          <ActionButton onClick={exports.handleDownload} disabled={exports.downloading || exports.premiumExporting} icon={<Download className="h-3.5 w-3.5" />} label={downloadLabel} />
        )}
      </div>
    </div>
  )
}

/**
 * The head of a previewed file, laid out like the reference desktop apps: the
 * file chip (its menu holds what can be done with the file), and on the right
 * the view switch for files with a readable source or the zoom for a laid-out
 * page.
 */
export function DirectFileToolbar({ filename, type, file = {}, tabbed = false, view = 'preview', setView, zoom = null, annotateOpen = false, onToggleAnnotate = null, t }) {
  const preview = { ...file, filename, type, label: type.toUpperCase() }
  const kind = classifyDirectFile(preview)
  const showSourceSwitch = setView && canViewDirectFileSource(preview)
  return (
    <div data-testid="preview-command-bar" data-source-switch={showSourceSwitch || undefined} className="chat-preview-toolbar chat-direct-file-toolbar flex min-h-12 shrink-0 items-center gap-2 border-b border-ink/10 bg-paper px-3 py-2">
      <FileActions key={`${file.url || ''}:${file.path || ''}:${file.previewRevision || ''}`} file={preview} tabbed={tabbed} t={t} />
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {showSourceSwitch && <FileViewToggle view={view} setView={setView} t={t} />}
        {zoom && ZOOMABLE_KINDS.has(kind) && view !== 'source' && <ZoomControl state={zoom} t={t} />}
        <RequestChangesButton open={annotateOpen} onToggle={onToggleAnnotate} t={t} />
      </div>
    </div>
  )
}

function RequestChangesButton({ open, onToggle, t }) {
  const shortcut = useAnnotationShortcut()
  if (typeof onToggle !== 'function') return null
  const label = t('chatPreview.annotateToggle')
  return (
    <button
      type="button"
      data-testid="preview-annotate-toggle"
      aria-expanded={open}
      aria-label={label}
      ref={shortcut}
      aria-keyshortcuts="Control+Shift+Period"
      title={t('chatPreview.pickHint') + ' · Ctrl+Shift+.'}
      onClick={onToggle}
      className="chat-preview-request inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-ink/10 bg-paper px-2 text-xs font-medium text-ink shadow-sm transition-colors hover:bg-paper-2 focus-visible:ring-2 focus-visible:ring-ink/25 aria-expanded:border-accent/25 aria-expanded:bg-accent-soft aria-expanded:text-accent-ink"
    >
      <RequestChangesIcon />
      <span className="chat-preview-request-label">{label}</span>
    </button>
  )
}

function ActionButton({ compact = false, disabled, icon, label, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={`inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-colors disabled:opacity-50 border border-ink/10 bg-paper text-ink-soft hover:bg-paper-2 hover:text-ink ${compact ? 'chat-preview-compact-action' : ''}`}
    >
      {icon}<span className={compact ? 'chat-preview-action-label' : ''}>{label}</span>
    </button>
  )
}

function FileViewToggle({ view, setView, t }) {
  return <Segmented value={view} onChange={setView} label={t('chatPreview.preview') + ' / ' + t('chatPreview.source')}
    options={[{ value: 'preview', label: t('chatPreview.preview'), buttonProps: { title: t('chatPreview.preview') }, icon: <Eye className="h-3.5 w-3.5" /> },
      { value: 'source', label: t('chatPreview.source'), buttonProps: { title: t('chatPreview.source') }, icon: <Code className="h-3.5 w-3.5" /> }]} />
}
