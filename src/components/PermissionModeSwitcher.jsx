import { useEffect, useRef, useState } from 'react'
import { ShieldCheck, ShieldAlert, Eye, Zap, ChevronUp } from 'lucide-react'
import PopoverPortal from './ui/PopoverPortal.jsx'
import { isCompositionEvent } from '../lib/compositionEvent.js'
import { useT } from '../i18n/I18nProvider.jsx'

const MODES = [
  { id: 'normal', icon: ShieldCheck, tone: 'text-ink-soft' },
  { id: 'acceptEdits', icon: Zap, tone: 'text-warning' },
  { id: 'plan', icon: Eye, tone: 'text-cyan' },
  { id: 'bypass', icon: ShieldAlert, tone: 'text-danger' },
]

/**
 * 权限档位切换器。对齐 Claude Code:随时能改「我要被问到什么程度」,
 * 而不是把审批堆到一个单独页面里。在聊天输入框内用 Shift+Tab 循环切换。
 */
export default function PermissionModeSwitcher({ mode = 'normal', onChange, disabled }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  const triggerRef = useRef(null)
  const panelRef = useRef(null)

  const current = MODES.find((m) => m.id === mode) || MODES[0]
  const Icon = current.icon

  useEffect(() => {
    if (!open) return undefined
    const onDocClick = (e) => {
      if (ref.current && !ref.current.contains(e.target) && !panelRef.current?.contains(e.target)) setOpen(false)
    }
    const onEsc = (e) => { if (e.key === 'Escape' && !e.defaultPrevented && !isCompositionEvent(e)) { setOpen(false); triggerRef.current?.focus() } }
    document.addEventListener('mousedown', onDocClick)
    window.addEventListener('keydown', onEsc)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      window.removeEventListener('keydown', onEsc)
    }
  }, [open])

  // Only the focused composer owns this shortcut. Elsewhere Shift+Tab must
  // retain native backwards navigation, especially in dialogs and the rail.
  useEffect(() => {
    if (disabled) return undefined
    const onKey = (e) => {
      if (e.defaultPrevented || e.key !== 'Tab' || !e.shiftKey
        || e.ctrlKey || e.altKey || e.metaKey || e.repeat
        || e.isComposing || e.keyCode === 229 || e.which === 229) return
      const composer = ref.current?.closest('.chat-composer')
      const target = e.target
      if (!composer || target !== document.activeElement
        || !target?.matches?.('textarea.chat-composer-input')
        || !composer.contains(target)
        || target.closest('[inert], [hidden], [aria-hidden="true"]')) return
      e.preventDefault()
      const idx = Math.max(0, MODES.findIndex((m) => m.id === mode))
      onChange?.(MODES[(idx + 1) % MODES.length].id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode, onChange, disabled])

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        ref={triggerRef}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={t(`approvals.mode.${current.id}Hint`)}
        className={`h-7 px-2 rounded-control border border-transparent bg-ink/[0.04] hover:bg-ink/[0.075] transition-colors flex items-center gap-1.5 text-xs disabled:opacity-50 ${current.tone}`}
      >
        <Icon className="w-3.5 h-3.5" strokeWidth={1.75} />
        <span>{t(`approvals.mode.${current.id}`)}</span>
        <ChevronUp className={`w-3 h-3 transition-transform ${open ? '' : 'rotate-180'}`} strokeWidth={1.75} />
      </button>

      {open && (
        <PopoverPortal anchorRef={triggerRef} ref={panelRef} align="start" width={288} onDismiss={() => setOpen(false)}>
        <div data-testid="permission-mode-popover" style={{ maxHeight: 'inherit' }} className="w-full overflow-y-auto rounded-card border border-ink/10 bg-paper shadow-[0_12px_32px_rgb(var(--color-shadow-rgb)/0.14)]">
          {MODES.map((m) => {
            const MIcon = m.icon
            const active = m.id === mode
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => { onChange?.(m.id); setOpen(false) }}
                className={`w-full text-left px-3 py-2.5 flex items-start gap-2.5 transition-colors ${
                  active ? 'bg-paper-2' : 'hover:bg-paper-2/60'
                }`}
              >
                <MIcon className={`w-4 h-4 mt-0.5 shrink-0 ${m.tone}`} />
                <span className="min-w-0">
                  <span className="block text-sm text-ink">
                    {t(`approvals.mode.${m.id}`)}
                    {active && <span className="ml-1.5 font-mono text-[0.5625rem] text-accent-ink">●</span>}
                  </span>
                  <span className="block text-xs text-ink-soft mt-0.5">{t(`approvals.mode.${m.id}Hint`)}</span>
                </span>
              </button>
            )
          })}
        </div>
        </PopoverPortal>
      )}
    </div>
  )
}
