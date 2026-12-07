import { useEffect, useRef } from 'react'
import { Brain, ChevronUp, Link2, Monitor, Moon, Settings, ShieldCheck, Sun, SunMedium, Wrench } from 'lucide-react'
import BrandMark from '../BrandMark.jsx'
import DesktopUpdateCard from '../DesktopUpdateCard.jsx'
import { UiContributionRenderer, useUiContributions } from '../../plugins/uiContributionRegistry.js'

const QUICK_THEMES = Object.freeze([
  { id: 'light', icon: SunMedium, labelKey: 'settings.themeLight' },
  { id: 'white', icon: Sun, labelKey: 'settings.themeWhite' },
  { id: 'dark', icon: Moon, labelKey: 'settings.themeDark' },
  { id: 'system', icon: Monitor, labelKey: 'settings.themeSystem' },
])

export default function AccountArea({
  compact = false,
  accountMenuOpen,
  accountMenuRef,
  localWorkspace = false,
  pendingApprovals = 0,
  theme = '',
  onThemeChange = null,
  user,
  onToggle,
  onNavigate,
  t,
}) {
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
      <MenuButton icon={ShieldCheck} label={t('approvals.nav')} badge={pendingApprovals} onClick={() => onNavigate({ path: '/approvals', requiresLogin: true })} />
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
      {typeof onThemeChange === 'function' && (
        <div
          data-testid="left-rail-theme-switcher"
          className="mt-1.5 border-t border-ink/10 px-1 pt-2 pb-0.5"
        >
          <div className="mb-1.5 px-1.5 text-xs text-ink-fade">{t('settings.theme')}</div>
          <div
            role="group"
            aria-label={t('settings.theme')}
            className="grid grid-cols-2 gap-1 rounded-control bg-paper-2 p-1"
          >
            {QUICK_THEMES.map(({ id, icon: ThemeIcon, labelKey }) => {
              const active = theme === id
              const themeLabel = t(labelKey)
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`quick-theme-${id}`}
                  aria-pressed={active}
                  aria-label={themeLabel}
                  title={themeLabel}
                  onClick={() => onThemeChange(id)}
                  className={`flex h-7 items-center justify-center gap-1.5 rounded-[7px] px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30 ${
                    active
                      ? 'bg-paper font-medium text-ink shadow-[0_1px_2px_rgb(var(--color-shadow-rgb)/0.10)]'
                      : 'text-ink-fade hover:text-ink'
                  }`}
                >
                  <ThemeIcon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} aria-hidden="true" />
                  <span className="truncate">{themeLabel}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>}
    <DesktopUpdateCard compact={compact} />
    <div className={compact ? 'flex flex-col items-center gap-1' : 'flex items-center gap-1'}>
      {compact && (
        <button
          type="button"
          data-testid="left-rail-settings-shortcut"
          onClick={() => onNavigate({ path: '/settings', requiresLogin: true })}
          title={`${t('nav.settings')} (Alt+,)`}
          aria-label={t('nav.settings')}
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-ink-fade transition-colors hover:bg-ink/[0.045] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30"
        >
          <Settings className="h-[17px] w-[17px]" strokeWidth={1.65} aria-hidden="true" />
        </button>
      )}
      <button ref={triggerRef} type="button" data-settings-focus-return onClick={onToggle} title={compact ? label : undefined} aria-label={label} aria-expanded={accountMenuOpen} className={`relative flex h-11 min-w-0 items-center rounded-control text-left transition-colors hover:bg-paper-2 ${compact ? 'w-full justify-center px-0' : 'flex-1 gap-2.5 px-2'}`}>
        <span className="relative inline-flex shrink-0">
          <BrandMark className="h-8 w-8 shrink-0 text-accent-ink" />
          {compact && pendingApprovals > 0 && (
            <span
              data-testid="account-pending-approvals-badge"
              className="absolute -right-0.5 -top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-pill bg-accent px-1 text-[0.625rem] font-medium leading-none text-accent-contrast"
            >
              {pendingApprovals > 99 ? '99+' : pendingApprovals}
            </span>
          )}
        </span>
        {!compact && <><span className="min-w-0 flex-1"><span className="block truncate text-ui font-medium text-ink">{label}</span>{sublabel && <span className="block truncate text-xs text-ink-fade">{sublabel}</span>}</span>{pendingApprovals > 0 && <span data-testid="account-pending-approvals-badge" data-compact-numeric-badge className="rounded-pill bg-accent px-1.5 text-[0.625rem] text-accent-contrast">{pendingApprovals > 99 ? '99+' : pendingApprovals}</span>}<ChevronUp className={`h-4 w-4 text-ink-fade transition-transform ${accountMenuOpen ? '' : 'rotate-180'}`} strokeWidth={1.65} /></>}
      </button>
      {!compact && (
        <button
          type="button"
          data-testid="left-rail-settings-shortcut"
          onClick={() => onNavigate({ path: '/settings', requiresLogin: true })}
          title={`${t('nav.settings')} (Alt+,)`}
          aria-label={t('nav.settings')}
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-ink-fade transition-colors hover:bg-ink/[0.045] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30"
        >
          <Settings className="h-[17px] w-[17px]" strokeWidth={1.65} aria-hidden="true" />
        </button>
      )}
    </div>
  </div>
}

function MenuButton({ icon: Icon, label, onClick, badge = 0 }) {
  return <button type="button" onClick={onClick} className="flex h-9 w-full items-center gap-2.5 rounded-control px-2.5 text-sm text-ink-soft transition-colors hover:bg-paper-2 hover:text-ink"><Icon className="h-4 w-4" strokeWidth={1.65} /><span className="flex-1 text-left">{label}</span>{badge > 0 && <span data-compact-numeric-badge className="rounded-pill bg-accent px-1.5 text-[0.625rem] text-accent-contrast">{badge > 99 ? '99+' : badge}</span>}</button>
}
