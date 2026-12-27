import { ArrowLeft, X } from 'lucide-react'
import { WORKBENCH_TOOLS } from '../../../lib/workbenchShortcuts.js'
import { clampWidth, MIN_WIDTH } from './rightWorkbenchLayout.js'

/**
 * The panel's frame: resize handle, title/status, and a slot for the action
 * bar. The bar itself is built by the panel (RightWorkbench) and passed in as
 * `toolbar`, so this file only knows where it sits, never what it does.
 */
export default function RightWorkbenchFrame({
  activeTab,
  contributedTabs = [],
  onClose,
  onTabChange,
  beginResize,
  embedded = false,
  isGenerating,
  onResetWidth,
  panelWidth,
  resizeWithKeyboard,
  statusMessage,
  t,
  toolbar,
}) {
  const tool = WORKBENCH_TOOLS.find(item => item.id === activeTab)
    || contributedTabs.find(item => item.tabId === activeTab)
  const title = tool?.labelKey ? t(tool.labelKey) : tool?.label || t('workbench.title')
  const buttonClass = 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-ink-soft hover:bg-ink/[0.06] hover:text-ink'
  return (
    <>
      {/* Embedded, the region around this pane owns the edge the reader drags —
          a second handle here would move the same edge from two places. */}
      {!embedded && (
        <button
          type="button"
          data-testid="workbench-resize-handle"
          className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none bg-transparent outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-transparent hover:after:bg-accent/50 focus-visible:after:bg-focus"
          aria-label={t('workbench.resize')}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={clampWidth(Number.MAX_SAFE_INTEGER)}
          aria-valuenow={panelWidth}
          aria-orientation="vertical"
          role="separator"
          onPointerDown={beginResize}
          onKeyDown={resizeWithKeyboard}
          onDoubleClick={onResetWidth}
        />
      )}

      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-ink/10 px-3">
        {embedded && activeTab !== 'entry' && (
          <button type="button" data-testid="workbench-back-home" className={buttonClass}
            title={t('workbench.entryHome')} aria-label={t('workbench.entryHome')} onClick={() => onTabChange('entry')}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-xs font-semibold text-ink">{title}</h2>
            {isGenerating && <span className="h-1.5 w-1.5 shrink-0 rounded-pill bg-running motion-safe:animate-pulse" aria-hidden="true" />}
          </div>
          {(statusMessage || isGenerating) && (
            <p className="truncate text-xs leading-5 text-ink-fade" title={statusMessage || undefined}>
              {statusMessage || t('workbench.active')}
            </p>
          )}
        </div>
        {toolbar}
        {embedded && (
          <button type="button" data-testid="workbench-close" className={buttonClass}
            title={t('workbench.close')} aria-label={t('workbench.close')} onClick={onClose}>
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </header>
    </>
  )
}
