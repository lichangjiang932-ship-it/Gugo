import { ListChecks } from 'lucide-react'
import SessionResults from '../outcomes/SessionResults.jsx'
import ConversationFinder from '../chatMessages/ConversationFinder.jsx'

import { previewShortcutLabel } from '../../../lib/previewShortcuts.js'
import { ChatPreviewButton, ChatSessionHeading, ChatWorkbenchToggle } from './ChatSessionHeader.jsx'

/** The task list's progress at a glance: a ring that fills as tasks finish. */
function TodoProgressRing({ done, total }) {
  const radius = 6.25
  const circumference = 2 * Math.PI * radius
  const ratio = total > 0 ? done / total : 0
  const complete = total > 0 && done >= total
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" data-testid="header-plan-ring">
      <circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="1.75" />
      <circle
        cx="8" cy="8" r={radius} fill="none"
        stroke={complete ? 'rgb(var(--color-success-rgb))' : 'rgb(var(--color-running-rgb))'}
        strokeWidth="1.75" strokeLinecap="round"
        strokeDasharray={circumference} strokeDashoffset={circumference * (1 - Math.max(ratio, done > 0 ? 0.06 : 0))}
        transform="rotate(-90 8 8)"
        className="transition-[stroke-dashoffset] duration-300"
      />
      {complete && <path d="M5.4 8.2l1.7 1.7 3.5-3.6" fill="none" stroke="rgb(var(--color-success-rgb))" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  )
}

/**
 * The bar above the transcript: what this conversation is, and the panels it can
 * bring up.
 *
 * The controls are one row by design — title, then the task list, the preview
 * and the sidebar, in the order a reader reaches for them (per-session file
 * changes live in the Stats tab and the right workbench) — and the panel each
 * one opens lives elsewhere, because the header's `backdrop-blur` makes it the
 * containing block for absolutely positioned children. That is why this is a
 * component and not markup inline in the view: everything that decides *what*
 * these buttons are sits in one file, and the view only says which conversation
 * they are about.
 */
export default function ChatSessionHeaderBar({
  activeSession = null,
  transcript,
  hasMessages = true,
  hasWorkspace = false,
  workspacePath = '',
  onClosePlan,
  onOpenPlan,
  onOpenPreview,
  onWorkbenchToggle,
  planVisible = false,
  previewOpen = false,
  t,
  todos = null,
  viewTab = 'chat',
  onViewTabChange = null,
  workbenchOpen = false,
}) {
  const showTranscriptTools = viewTab === 'chat' && hasMessages && transcript
  const scope = JSON.stringify([transcript?.ownerScope, transcript?.sessionId])
  const previewLabel = t('workbench.preview')
  const previewTitle = t('workbench.previewWithShortcut', { label: previewLabel, shortcut: previewShortcutLabel() })
  // The task list's progress, on the button that opens it: the one number a
  // reader glances at to know where a long turn is.
  const todoList = (Array.isArray(todos) ? todos : Array.isArray(activeSession?.todos) ? activeSession.todos : [])
    .filter((todo) => String(todo?.content || todo?.activeForm || todo?.title || '').trim())
  const todosDone = todoList.filter((todo) => todo?.status === 'completed').length
  const todoProgress = todoList.length > 0 ? `${todosDone}/${todoList.length}` : ''
  const planTitle = todoProgress
    ? `${t('workbench.planCardTitle')} · ${t('workbench.planProgress', { done: todosDone, total: todoList.length })}`
    : t('workbench.planCardTitle')
  return (
    <header className="chat-session-header flex h-12 shrink-0 items-center gap-2 px-4 backdrop-blur-sm" data-chat-context={hasWorkspace ? 'project' : 'conversation'}>
      <ChatSessionHeading hasWorkspace={hasWorkspace} workspacePath={workspacePath} title={activeSession?.title || t('nav.newChat')} data-testid="chat-session-title" />
      {typeof onViewTabChange === 'function' && (hasMessages || viewTab !== 'chat') && (
        <nav className="chat-view-tabs" role="tablist" aria-label={t('chatMessages.tabConversation')}>
          <button
            type="button"
            role="tab"
            data-testid="chat-tab-conversation"
            aria-selected={viewTab === 'chat'}
            className={`chat-view-tab ${viewTab === 'chat' ? 'is-active' : ''}`}
            onClick={() => onViewTabChange('chat')}
          >
            {t('chatMessages.tabConversation')}
          </button>
          <button
            type="button"
            role="tab"
            data-testid="chat-tab-trace"
            aria-selected={viewTab === 'trace'}
            className={`chat-view-tab ${viewTab === 'trace' ? 'is-active' : ''}`}
            onClick={() => onViewTabChange('trace')}
          >
            {t('chatMessages.tabTrace')}
          </button>
          <button
            type="button"
            role="tab"
            data-testid="chat-tab-stats"
            aria-selected={viewTab === 'stats'}
            className={`chat-view-tab ${viewTab === 'stats' ? 'is-active' : ''}`}
            onClick={() => onViewTabChange('stats')}
          >
            {t('chatMessages.tabStats')}
          </button>
        </nav>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {showTranscriptTools && transcript.sessionId && transcript.ownerScope && (
          <SessionResults key={`results:${scope}`} workspacePath={workspacePath} {...transcript} />
        )}
        {showTranscriptTools && (
          <ConversationFinder key={`find:${scope}`} messages={transcript.messages} onReveal={transcript.onReveal} />
        )}
        <button type="button" data-testid="header-plan-toggle" data-has-progress={todoProgress ? true : undefined} aria-pressed={planVisible || undefined} onClick={() => (planVisible ? onClosePlan?.() : onOpenPlan?.())} onKeyDown={(event) => { if (event.key === 'Escape' && planVisible) { event.preventDefault(); onClosePlan?.() } }} title={planTitle} aria-label={planTitle} className={`chat-chrome-button inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-control text-xs text-ink/75 hover:bg-ink/[0.06] hover:text-ink ${todoProgress ? 'chat-plan-chip px-2.5 text-ink' : 'w-8'}`}>
          {todoProgress
            ? <TodoProgressRing done={todosDone} total={todoList.length} />
            : <ListChecks className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />}
          {todoProgress && <span className="font-mono tabular-nums text-ink" data-testid="header-plan-progress" aria-hidden="true">{todoProgress}</span>}
        </button>
        <ChatPreviewButton
          open={previewOpen || undefined}
          onClick={onOpenPreview}
          label={previewLabel}
          shortcut={previewShortcutLabel()}
          title={previewTitle}
          aria-label={previewTitle}
          data-testid="chat-preview-toggle"
        />
        <ChatWorkbenchToggle
          open={workbenchOpen}
          onClick={onWorkbenchToggle}
          title={t(workbenchOpen ? 'workbench.hide' : 'workbench.show')}
          aria-label={t(workbenchOpen ? 'workbench.hide' : 'workbench.show')}
          aria-controls="right-workbench"
          aria-expanded={workbenchOpen}
          data-testid="workbench-toggle"
        />
      </div>
    </header>
  )
}
