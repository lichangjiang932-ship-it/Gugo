import SessionResults from '../outcomes/SessionResults.jsx'
import ConversationFinder from '../chatMessages/ConversationFinder.jsx'

import { previewShortcutLabel } from '../../../lib/previewShortcuts.js'
import { ChatPreviewButton, ChatSessionHeading, ChatWorkbenchToggle } from './ChatSessionHeader.jsx'

/**
 * The bar above the transcript: what this conversation is, and the panels it can
 * bring up.
 *
 * The controls are one row by design: title, transcript actions, preview and
 * sidebar. Their panels live elsewhere, outside the header's backdrop-blur
 * containing block. That is why this is a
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
  onOpenPreview,
  onWorkbenchToggle,
  previewOpen = false,
  t,
  viewTab = 'chat',
  onViewTabChange = null,
  workbenchOpen = false,
}) {
  const showTranscriptTools = viewTab === 'chat' && hasMessages && transcript
  const scope = JSON.stringify([transcript?.ownerScope, transcript?.sessionId])
  const previewLabel = t('workbench.preview')
  const previewTitle = t('workbench.previewWithShortcut', { label: previewLabel, shortcut: previewShortcutLabel() })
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
