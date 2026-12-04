import { FileText, Folder, MessageSquare } from 'lucide-react'
import { useT } from '../../i18n/I18nProvider.jsx'
import PopoverPortal from '../../components/ui/PopoverPortal.jsx'

function iconForItem(kind) {
  if (kind === 'directory') return Folder
  if (kind === 'session') return MessageSquare
  return FileText
}

export default function MentionMenu({
  items,
  selectedIndex,
  loading = false,
  listRef,
  anchorRef,
  onDismiss,
  onSelect,
  onHighlight,
}) {
  const { t } = useT()
  const hasFiles = items.some((entry) => entry.group === 'files')
  const hasSessions = items.some((entry) => entry.group === 'sessions')
  const showGroupHeaders = hasFiles && hasSessions

  return (
    <PopoverPortal anchorRef={anchorRef} matchAnchorWidth heightLimit={320} onDismiss={onDismiss}>
      <div
        ref={listRef}
        id="mention-menu"
        data-testid="mention-menu"
        role="listbox"
        aria-label={t('chatMessages.mentionFilesHeading')}
        style={{ maxHeight: 'inherit' }}
        className="relative w-full isolate overflow-y-auto overscroll-contain rounded-card border border-ink/10 bg-paper p-1.5 shadow-[0_18px_50px_rgb(var(--color-shadow-rgb)/0.14),0_2px_8px_rgb(var(--color-shadow-rgb)/0.06)] [scrollbar-width:thin]"
        onMouseDown={(event) => event.preventDefault()}
      >
        {items.length === 0 ? (
          <div className="px-3 py-5 text-center text-[0.8125rem] text-ink-fade">
            {loading ? t('common.loading') : t('chatMessages.mentionEmpty')}
          </div>
        ) : items.map((entry, index) => {
          const selected = index === selectedIndex
          const Icon = iconForItem(entry.kind)
          const showHeader = showGroupHeaders && (index === 0 || items[index - 1].group !== entry.group)
          return (
            <div key={entry.id}>
              {showHeader && (
                <div className="px-2.5 pb-1 pt-1.5 text-xs font-medium uppercase tracking-wide text-ink-fade">
                  {entry.group === 'files'
                    ? t('chatMessages.mentionFilesHeading')
                    : t('chatMessages.mentionSessionsHeading')}
                </div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={selected}
                data-mention-index={index}
                onMouseEnter={() => onHighlight(index)}
                onClick={() => onSelect(entry)}
                title={entry.path || entry.label}
                className={`group flex w-full items-center gap-2 rounded-[9px] px-2.5 py-1.5 text-left transition-colors duration-100 ${selected ? 'bg-ink/[0.07] text-ink' : 'text-ink-soft hover:bg-ink/[0.04] hover:text-ink'}`}
              >
                <span className={`flex w-4 shrink-0 items-center justify-center transition-colors ${selected ? 'text-ink-soft' : 'text-ink-fade group-hover:text-ink-soft'}`}>
                  <Icon aria-hidden="true" strokeWidth={1.7} className="h-3.5 w-3.5" />
                </span>
                <span className="max-w-[50%] shrink-0 truncate text-[0.8125rem] font-medium leading-5">
                  {entry.label}
                </span>
                {entry.detail && (
                  <span className="min-w-0 flex-1 truncate font-mono text-xs leading-5 text-ink-fade/85">
                    {entry.detail}
                  </span>
                )}
              </button>
            </div>
          )
        })}
      </div>
    </PopoverPortal>
  )
}
