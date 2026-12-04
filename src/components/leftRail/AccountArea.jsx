import { useEffect, useRef } from 'react'
import { Brain, ChevronUp, Link2, Settings, Wrench } from 'lucide-react'
import BrandMark from '../BrandMark.jsx'
import DesktopUpdateCard from '../DesktopUpdateCard.jsx'
import { UiContributionRenderer, useUiContributions } from '../../plugins/uiContributionRegistry.js'

export default function AccountArea({ compact = false, accountMenuOpen, accountMenuRef, localWorkspace = false, user, onToggle, onNavigate, t }) {
  const contributedMenuItems = useUiContributions('account-menu')
  const menuRef = useRef(null)
  const triggerRef = useRef(null)
  // On a single-user install the account is a machine, and `local@gugo.invalid`
  // was being drawn where a reader looks for their own name — so the control
  // read as account details rather than as the way to settings, connections,
  // skills and memory. It says what the menu is instead of who the user is;
  // signed in, it keeps saying who.
  const label = localWorkspace ? t('nav.localWorkspace') : (user.name || t('settings.account'))
  const sublabel = localWorkspace ? t('nav.localWorkspaceHint') : user.email
  useEffect(() => {
    if (accountMenuOpen) menuRef.current?.querySelector('button, a[href]')?.focus()
  }, [accountMenuOpen])
  return <div ref={accountMenuRef} className="relative border-t border-ink/10 pt-2">
    {accountMenuOpen && <div ref={menuRef} data-left-rail-account-menu onKeyDown={(event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onToggle()
      triggerRef.current?.focus({ preventScroll: true })
    }} className={`absolute bottom-full z-30 mb-2 w-56 max-w-[calc(100vw-16px)] max-h-[calc(100dvh-72px)] overflow-y-auto rounded-card border border-ink/15 bg-paper p-1.5 shadow-xl ${compact ? 'left-0' : 'left-0 right-0'}`}>
      <MenuButton icon={Link2} label={t('access.title')} onClick={() => onNavigate({ path: '/access', requiresLogin: true })} />
      <MenuButton icon={Settings} label={t('nav.settings')} onClick={() => onNavigate({ path: '/settings', requiresLogin: true })} />
      <MenuButton icon={Wrench} label={t('nav.skills')} onClick={() => onNavigate({ path: '/skills' })} />
      {/* Memory is listed here because it has no other entry point: the rail's
          icon row used to reach it, and removing that row would have left the
          page reachable only by typing the URL. */}
      <MenuButton icon={Brain} label={t('nav.memory')} onClick={() => onNavigate({ path: '/memory' })} />
      {contributedMenuItems.map((contribution) => contribution.component
        ? <UiContributionRenderer
            key={contribution.key}
            contribution={contribution}
            context={{ onNavigate, t }}
          />
        : <MenuButton
            key={contribution.key}
            icon={contribution.icon || Link2}
            label={contribution.labelKey ? t(contribution.labelKey) : contribution.label}
            onClick={() => onNavigate({ path: contribution.path, requiresLogin: contribution.requiresLogin })}
          />)}
    </div>}
    <DesktopUpdateCard compact={compact} />
    <div className={compact ? '' : 'flex items-center gap-1'}>
      <button ref={triggerRef} type="button" data-settings-focus-return onClick={onToggle} title={compact ? label : undefined} aria-label={label} aria-expanded={accountMenuOpen} className={`flex h-11 min-w-0 items-center rounded-control text-left transition-colors hover:bg-paper-2 ${compact ? 'w-full justify-center px-0' : 'flex-1 gap-2.5 px-2'}`}>
        <BrandMark className="h-8 w-8 shrink-0 text-accent-ink" />
        {!compact && <><span className="min-w-0 flex-1"><span className="block truncate text-ui font-medium text-ink">{label}</span>{sublabel && <span className="block truncate text-xs text-ink-fade">{sublabel}</span>}</span><ChevronUp className={`h-4 w-4 text-ink-fade transition-transform ${accountMenuOpen ? '' : 'rotate-180'}`} /></>}
      </button>
      {!compact && (
        <button
          type="button"
          data-testid="left-rail-settings-shortcut"
          onClick={() => onNavigate({ path: '/settings', requiresLogin: true })}
          title={`${t('nav.settings')} (Alt+,)`}
          aria-label={t('nav.settings')}
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-ink-fade transition-colors hover:bg-paper-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30"
        >
          <Settings className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </div>
  </div>
}

function MenuButton({ icon: Icon, label, onClick, badge = 0 }) {
  return <button type="button" onClick={onClick} className="flex h-9 w-full items-center gap-2.5 rounded-control px-2.5 text-sm text-ink-soft hover:bg-paper-2"><Icon className="h-4 w-4" /><span className="flex-1 text-left">{label}</span>{badge > 0 && <span data-compact-numeric-badge className="rounded-pill bg-accent px-1.5 text-[0.625rem] text-accent-contrast">{badge > 99 ? '99+' : badge}</span>}</button>
}
