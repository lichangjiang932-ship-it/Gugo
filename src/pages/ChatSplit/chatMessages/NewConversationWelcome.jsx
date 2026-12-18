import { useRef, useState } from 'react'
import ProjectContinuity from './ProjectContinuity.jsx'
import WelcomeLandscape from './WelcomeLandscape.jsx'
import TaskBriefDialog from './TaskBriefDialog.jsx'
import { AlertTriangle, ArrowUpRight, ListPlus, BarChart3, Bug, FileText, FolderOpen, Globe2, GitPullRequest, Map, Presentation, Sparkles } from 'lucide-react'
import BrandMark from '../../../components/BrandMark.jsx'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { projectHue } from '../../../lib/projectGlyph.js'

/**
 * What a new conversation offers to start with. Two sets, chosen by context:
 * with a project open the starters are about that code (the way Claude Code and
 * Codex open), without one they are the general tasks Gugo also does well.
 * Every starter has a short card title and a full, sendable prompt; the ones
 * that need the reader's own words end with a colon and leave the cursor there.
 */
const CODE_STARTERS = [
  { key: 'codeExplain', icon: Map, tone: 'running' },
  { key: 'codeBug', icon: Bug, tone: 'danger' },
  { key: 'codeFeature', icon: Sparkles, tone: 'accent' },
  { key: 'codeReview', icon: GitPullRequest, tone: 'warning' },
]

const GENERAL_STARTERS = [
  { key: 'research', icon: Globe2, tone: 'running' },
  { key: 'doc', icon: FileText, tone: 'accent' },
  { key: 'data', icon: BarChart3, tone: 'warning' },
  { key: 'slides', icon: Presentation, tone: 'danger' },
]

const TONE = Object.freeze({
  accent: 'bg-accent/10 text-accent-ink',
  running: 'bg-running/10 text-running',
  warning: 'bg-warning/10 text-warning',
  danger: 'bg-danger/10 text-danger',
})

function greetingKey(hour) {
  if (hour < 11) return 'welcome.greetingMorning'
  if (hour < 18) return 'welcome.greetingAfternoon'
  return 'welcome.greetingEvening'
}

function projectName(path) {
  return String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
}

/**
 * The readiness kinds the reader has to do something about. `loading` is not one
 * of them — it resolves on its own — and `provider-chat-only` can still send.
 */
const BLOCKING_READINESS_KINDS = new Set([
  'unconfigured',
  'empty',
  'selection-required',
  'provider-unverified',
  'provider-unavailable',
  'provider-changed',
  'error',
])

export default function NewConversationWelcome({
  onPromptSelect,
  draft = '',
  projectHistory,
  workspacePath = '',
  modelReadinessKind = '',
  onConfigureModel,
}) {
  const { t } = useT()
  const project = projectName(workspacePath)
  const starters = project ? CODE_STARTERS : GENERAL_STARTERS
  const [category, setCategory] = useState(null)
  const [briefOpen, setBriefOpen] = useState(false)
  const launchpad = useRef(null)
  const active = category ?? starters

  function insertPrompt(prompt, original, append = false) {
    onPromptSelect?.(current => {
      if (current === original || !current || current === prompt) return prompt
      // Never discard edits, including text arriving while the planner was open.
      const untouched = [...GENERAL_STARTERS, ...CODE_STARTERS].some(item => current === t(`welcome.${item.key}Prompt`))
      if (untouched && !append) return prompt
      return current.endsWith(`\n\n${prompt}`) ? current : `${current}\n\n${prompt}`
    })
    setBriefOpen(false)
    const composer = launchpad.current?.closest('[data-chat-main-area]')?.querySelector('textarea.chat-composer-input')
    if (composer) requestAnimationFrame(() => {
      if (!composer.isConnected || !launchpad.current) return
      composer.focus()
      composer.setSelectionRange(composer.value.length, composer.value.length)
    })
  }
  // The page used to look ready to work while the only thing stopping it was a
  // small line under the composer. The blocker belongs where the reader is
  // looking when they arrive.
  const modelBlocked = BLOCKING_READINESS_KINDS.has(String(modelReadinessKind))

  return (
    <section
      ref={launchpad} className="welcome-launchpad"
      aria-labelledby="new-conversation-title"
      data-testid="new-conversation-welcome"
      data-context={project ? 'project' : 'general'}
    >
      <div className="welcome-hero">
        <WelcomeLandscape />
        <div className="welcome-copy">
          <div className="mb-3 flex items-center gap-2 text-ui font-semibold tracking-tight">
            <GugoMark />
            <span>Gugo</span>
            {project && (
              <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-normal text-ink-soft" data-testid="welcome-project">
                <span aria-hidden="true">/</span>
                <FolderOpen className="h-3.5 w-3.5 shrink-0" style={{ color: `hsl(${projectHue(project)} 55% 45%)` }} aria-hidden="true" />
                <span className="truncate" title={workspacePath}>{project}</span>
              </span>
            )}
          </div>
          <h1 id="new-conversation-title" className="font-semibold text-ink">
            {t('welcome.title', { greeting: t(greetingKey(new Date().getHours())) })}
          </h1>
          <p className="mt-2 text-balance text-ui leading-6 text-ink-soft">
            {t(project ? 'welcome.hint' : 'welcome.hintNoProject')}
          </p>
        </div>
      </div>

      {modelBlocked && (
        <div
          data-testid="welcome-model-blocker"
          role="status"
          className="mt-4 flex w-full items-center gap-3 rounded-card border border-warning/30 bg-warning/5 px-3.5 py-2.5 text-left"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-warning" strokeWidth={1.8} aria-hidden="true" />
          <p className="min-w-0 flex-1 text-xs leading-5 text-ink-soft">{t('welcome.modelNotReady')}</p>
          <button
            type="button"
            data-testid="welcome-configure-model"
            onClick={() => onConfigureModel?.()}
            className="h-8 shrink-0 rounded-control border border-ink/15 bg-paper px-3 text-xs text-ink transition-colors hover:bg-paper-2"
          >
            {t('welcome.modelNotReadyAction')}
          </button>
        </div>
      )}

      <div className="welcome-tools mb-3 mt-5 flex flex-wrap items-center justify-between gap-2">
        <div className="welcome-switch flex text-xs font-medium" role="group" aria-label={t('welcome.category')}>
          {[GENERAL_STARTERS, CODE_STARTERS].map(group => (
            <button type="button" key={group[0].key} aria-pressed={active === group}
              onClick={() => setCategory(group)}>
              {t(group === CODE_STARTERS ? 'welcome.code' : 'welcome.general')}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {projectHistory && <ProjectContinuity key={JSON.stringify([projectHistory.ownerScope, projectHistory.agentId])}
            history={projectHistory} workspacePath={workspacePath} draft={draft} onInsert={text => insertPrompt(text, undefined, true)} />}
          <button type="button" onClick={() => setBriefOpen(true)} data-testid="task-brief-open"
            aria-haspopup="dialog" className="inline-flex min-h-9 items-center gap-1.5 rounded-control px-2.5 text-ui font-medium text-accent-ink hover:bg-accent/10">
            <ListPlus size={17} aria-hidden="true" />{t('welcome.plan')}
          </button>
        </div>
      </div>
      <StarterGrid starters={active} onSelect={insertPrompt} t={t} />
      <ShortcutLegend t={t} />
      {briefOpen && <TaskBriefDialog draft={draft} onApply={insertPrompt} onClose={() => setBriefOpen(false)} />}
    </section>
  )
}

function StarterGrid({ starters, onSelect, t }) {
  return (
    <div className="welcome-grid" data-testid="welcome-starters">
      {starters.map(({ key, icon: Icon, tone }) => (
        <button
          key={key}
          type="button"
          data-testid="welcome-starter"
          data-starter={key}
          onClick={() => onSelect(t(`welcome.${key}Prompt`))}
          className="group flex min-w-0 items-center gap-3.5 rounded-card border border-ink/[0.09] bg-surface p-4 text-left transition-all hover:-translate-y-px hover:border-ink/20 hover:shadow-[0_4px_14px_rgb(var(--color-shadow-rgb)/0.06)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30 motion-reduce:transition-none motion-reduce:hover:translate-y-0"
        >
          <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${TONE[tone]}`} aria-hidden="true">
            <Icon className="h-[19px] w-[19px]" strokeWidth={1.75} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-1.5">
              <span className="truncate text-ui font-medium text-ink">{t(`welcome.${key}Title`)}</span>
              <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-ink-fade opacity-50 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100 motion-reduce:transition-none motion-reduce:group-hover:translate-x-0 motion-reduce:group-hover:translate-y-0" strokeWidth={1.75} aria-hidden="true" />
            </span>
            <span className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-ink-soft">{t(`welcome.${key}Desc`)}</span>
          </span>
        </button>
      ))}
    </div>
  )
}

function ShortcutLegend({ t }) {
  const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '')
  const items = [
    { keys: '/', label: t('welcome.shortcutCommands') },
    { keys: isMac ? '⌘K' : 'Ctrl+K', label: t('welcome.shortcutSearch') },
    { keys: isMac ? '⌥N' : 'Alt+N', label: t('welcome.shortcutNewChat') },
    { keys: isMac ? '⌥,' : 'Alt+,', label: t('welcome.shortcutSettings') },
  ]
  return (
    <div
      data-testid="welcome-shortcuts"
      className="mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 text-xs text-ink-fade"
    >
      {items.map(({ keys, label }) => (
        <span key={keys} className="inline-flex items-center gap-1.5">
          <kbd className="rounded border border-ink/10 bg-paper-2/60 px-1.5 py-0.5 font-mono text-xs text-ink-soft">
            {keys}
          </kbd>
          <span>{label}</span>
        </span>
      ))}
    </div>
  )
}

function GugoMark() {
  return (
    <div
      data-testid="gugo-mark"
      className="flex shrink-0 items-center justify-center"
      aria-hidden="true"
    >
      <BrandMark className="h-7 w-7 text-accent-ink" />
    </div>
  )
}
