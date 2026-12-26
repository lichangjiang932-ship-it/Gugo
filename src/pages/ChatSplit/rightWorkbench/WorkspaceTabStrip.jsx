import { useEffect, useRef } from 'react'
import { FilePlus, Maximize2, Minimize2, Plus, X } from 'lucide-react'
import FileActions from '../preview/FileActions.jsx'
import FileTypeGlyph from '../../../components/FileTypeGlyph.jsx'
import FileNameLabel from '../../../components/FileNameLabel.jsx'
import { WORKBENCH_TOOLS } from '../../../lib/workbenchShortcuts.js'
import { TOOL_GLYPHS } from './workbenchToolGlyphs.js'
import './workbenchChrome.css'

function tabLabel(tab, contributions, t) {
  if (tab.kind !== 'tool') return tab.preview?.filename || t('workbench.untitledArtifact')
  if (tab.tool === 'entry') return t('workbench.newTab')
  const tool = WORKBENCH_TOOLS.find(item => item.id === tab.tool)
  const contribution = contributions.find(item => item.tabId === tab.tool)
  return tool ? t(tool.labelKey) : contribution?.labelKey ? t(contribution.labelKey) : contribution?.label || t('workbench.tools')
}

function TabGlyph({ tab }) {
  if (tab.kind !== 'tool') return <FileTypeGlyph type={tab.preview?.type} name={tab.preview?.filename} size={15} />
  const Icon = TOOL_GLYPHS[tab.tool] || FilePlus
  return <Icon className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.7} />
}

const ACTION = 'flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-ink-fade hover:bg-ink/5 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40'

export default function WorkspaceTabStrip({ tabs, activeId, contributions = [], onActivate, onCloseTab, onNew, onHide, onExpand, expanded, headerFile, toolbar, inlineToolbar = false, t }) {
  const activeRef = useRef(null)
  const focusAfterClose = useRef(false)
  const newRef = useRef(null)
  useEffect(() => {
    const tab = activeRef.current
    const list = tab?.closest('[role="tablist"]')
    const reveal = () => tab?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    reveal()
    if (focusAfterClose.current) {
      focusAfterClose.current = false
      const target = tab || newRef.current
      target?.focus({ preventScroll: true })
    }
    if (!list || typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [activeId, tabs.length])

  const closeTab = id => {
    if (!onCloseTab) return
    focusAfterClose.current = true
    onCloseTab(id)
  }
  const keyDown = (event, index) => {
    if (event.key === 'Delete') {
      event.preventDefault()
      closeTab(tabs[index].id)
      return
    }
    let next
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length
    if (event.key === 'Home') next = 0
    if (event.key === 'End') next = tabs.length - 1
    if (next === undefined) return
    event.preventDefault()
    onActivate?.(tabs[next].id)
    event.currentTarget.closest('[role="tablist"]')?.querySelectorAll('[role="tab"]')[next]?.focus()
  }
  return (
    <div data-testid="workspace-tabbar" className="relative z-50 flex min-w-0 shrink-0 flex-col bg-paper">
      <div data-testid="workspace-tab-row" className="workbench-tab-row flex h-10 min-w-0 items-center gap-1 border-b border-ink/10 px-1.5">
        <div role="tablist" aria-label={t('chatPreview.openTabs')} className="workbench-tab-list flex min-w-0 shrink items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {tabs.map((tab, index) => {
            const active = tab.id === activeId
            const label = tabLabel(tab, contributions, t)
            const title = tab.artifact?.directFile?.path || tab.artifact?.preview?.path || label
            return (
              <div key={tab.id} data-active={String(active)} className={`workbench-resource-tab relative flex h-8 min-w-0 max-w-[min(185px,100%)] shrink-0 items-center rounded-md ${active ? 'text-ink' : 'text-ink-soft hover:bg-ink/5'}`}>
                <button role="tab" type="button" aria-selected={active} aria-keyshortcuts="Delete" tabIndex={active ? 0 : -1} aria-label={label}
                  title={title} ref={active ? activeRef : null} data-testid="workspace-tab" data-kind={tab.kind || 'artifact'} data-tool={tab.tool}
                  onClick={() => onActivate?.(tab.id)}
                  onAuxClick={event => { if (event.button === 1) { event.preventDefault(); closeTab(tab.id) } }}
                  onKeyDown={event => keyDown(event, index)}
                  className={`flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-l-md px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/40 ${active ? 'font-medium' : ''}`}>
                  <span className="shrink-0"><TabGlyph tab={tab} /></span>
                  {tab.kind === 'tool' ? <span className="truncate">{label}</span> : <FileNameLabel value={label} />}
                </button>
                <button type="button" data-testid="workspace-tab-close" aria-label={t('chatPreview.closeTab', { filename: label })}
                  title={t('chatPreview.closeTab', { filename: label })} tabIndex={active ? 0 : -1} onClick={() => closeTab(tab.id)}
                  className="workbench-tab-close mr-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-fade hover:bg-ink/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/40">
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )
          })}
        </div>
        <button type="button" ref={newRef} data-testid="workspace-tab-new" className={ACTION} onClick={onNew} aria-label={t('workbench.newTab')} title={t('workbench.newTab')}><Plus className="h-4 w-4" aria-hidden="true" /></button>
        <div className="workbench-tab-actions ms-auto flex shrink-0 items-center gap-0.5">
          {inlineToolbar && <div className="workbench-inline-toolbar">{toolbar}</div>}
          <button type="button" data-testid="workspace-expand" className={ACTION} onClick={onExpand} aria-pressed={expanded} aria-label={t(expanded ? 'workbench.collapsePanel' : 'workbench.expandPanel')} title={t(expanded ? 'workbench.collapsePanel' : 'workbench.expandPanel')}>{expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}</button>
          <button type="button" data-testid="workspace-hide" className={ACTION} onClick={onHide} aria-label={t('workbench.hide')} title={t('workbench.hide')}><X className="h-4 w-4" aria-hidden="true" /></button>
        </div>
      </div>
      {(headerFile || (!inlineToolbar && toolbar)) && <div data-testid="workspace-context-toolbar" className="workbench-context-row relative flex min-h-8 min-w-0 shrink-0 items-center justify-end gap-1 border-b border-ink/10 px-2">
        {headerFile && <>
          <div className="min-w-0 flex-1 text-xs text-ink-fade" title={headerFile.path || headerFile.filename}>
            <FileNameLabel value={headerFile.filename} />
          </div>
          <FileActions key={activeId} compact file={headerFile} t={t} />
        </>}
        {!inlineToolbar && toolbar}
      </div>}
    </div>
  )
}
