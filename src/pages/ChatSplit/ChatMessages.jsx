import { useEffect, useMemo } from 'react'
import { ChevronDown } from 'lucide-react'
import { useT } from '../../i18n/I18nProvider.jsx'
import { messageIndexForTurn, subscribeRevealTurn } from '../../lib/chatMessageSignals.js'
import { buildPriorSessionArtifactReferences } from '../../lib/sessionArtifactReferences.js'
import MessageRow from './chatMessages/MessageRow.jsx'
import ChatMiniTimeline from './chatMessages/ChatMiniTimeline.jsx'
import ConversationTodoList from './chatMessages/ConversationTodoList.jsx'
import NewConversationWelcome from './chatMessages/NewConversationWelcome.jsx'
import ScrollFadeContainer from '../../components/ui/ScrollFadeContainer.jsx'
import useChatMessageViewport from './chatMessages/useChatMessageViewport.js'

export default function ChatMessages({
  messages,
  sessionId,
  recoveryOwnerScope,
  workspacePath = '',
  onSideEffectResolved,
  onModelRequestResumed,
  workbenchMessage,
  isGenerating = false,
  todos = [],
  onForkMessage,
  forkingMessageId = '',
  onManageModels,
  onAuthorizeDirectoryRequest,
  onRejectDirectoryRequest,
  onAnswerClarification,
  onOpenArtifact,
  onOpenInPreview,
  onExpandCompaction,
  onRetryModelFailure,
  onPromptSelect,
  routeHash = '',
  modelReadinessKind = '',
  onConfigureModel,
}) {
  const { t, lang } = useT()
  const viewport = useChatMessageViewport({ messages, routeHash })
  // A plan step can point at the turn that proved it. The list owns the scrolling
  // (it may be windowed), so the request arrives as an event and is resolved here,
  // against the same full-array index the mini timeline uses.
  const revealTurn = viewport.scrollToTurn
  useEffect(() => subscribeRevealTurn((turnId) => {
    const index = messageIndexForTurn(messages, turnId)
    if (index >= 0) revealTurn(index)
  }), [messages, revealTurn])
  const {
    hiddenCount,
    visibleMessages,
    showJumpToLatest,
    onContentResize,
    bindContainer,
    loadEarlierMessages,
    activeTurnIndex,
    scrollToTurn,
    scrollToBottom,
  } = viewport
  const generatingMessageId = isGenerating
    ? [...messages].reverse().find((message) => message?.role === 'assistant')?.id
    : null
  const priorArtifactReferencesByIndex = useMemo(
    () => buildPriorSessionArtifactReferences(messages, {
      ownerScope: recoveryOwnerScope,
      sessionId,
    }),
    [messages, recoveryOwnerScope, sessionId],
  )

  return (
    <div className="chat-messages-shell relative flex min-h-0 flex-1 flex-col">
      {workbenchMessage && (
        <div
          role="status"
          data-testid="workbench-message-banner"
          className="z-10 mx-auto w-full max-w-[780px] shrink-0 px-4 pt-3 sm:px-7"
        >
          <div className="rounded-card border border-ink/10 bg-paper-2/85 px-3 py-2 text-xs text-ink-soft backdrop-blur-sm">{workbenchMessage}</div>
        </div>
      )}
      <ScrollFadeContainer ref={bindContainer} onContentResize={onContentResize} className="chat-scroll-region relative min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-7 sm:py-7">
        <div className="chat-conversation-column mx-auto flex min-h-full w-full max-w-[780px] flex-col gap-0">
        {messages.length > 0 ? (
          <>
            {hiddenCount > 0 && (
              <div className="flex flex-col items-center gap-1 py-1 text-xs text-ink-fade tabular-nums">
                <button type="button" onClick={loadEarlierMessages} className="chat-chrome-button rounded-pill border border-ink-fade/40 bg-paper px-3 py-1.5 text-ink-soft hover:border-accent/50 hover:text-ink">
                  {t('chatWindow.loadEarlier')}
                </button>
                <span>{t('chatWindow.olderHidden', { count: hiddenCount })}</span>
              </div>
            )}
            {visibleMessages.map((msg, index) => (
              <MessageRow
                key={msg.id ?? hiddenCount + index}
                msg={msg}
                priorArtifactReferences={priorArtifactReferencesByIndex[hiddenCount + index]}
                sessionId={sessionId}
                workspacePath={workspacePath}
                recoveryOwnerScope={recoveryOwnerScope}
                onSideEffectResolved={onSideEffectResolved}
                onModelRequestResumed={onModelRequestResumed}
                rowKey={msg.id ?? hiddenCount + index}
                turnIndex={hiddenCount + index}
                generatingMessageId={generatingMessageId != null && msg.id === generatingMessageId ? generatingMessageId : null}
                lang={lang}
                isForkingMessage={msg.id === forkingMessageId}
                onAuthorizeDirectoryRequest={onAuthorizeDirectoryRequest}
                onRejectDirectoryRequest={onRejectDirectoryRequest}
                onAnswerClarification={onAnswerClarification}
                onExpandCompaction={onExpandCompaction}
                onOpenArtifact={onOpenArtifact}
                onOpenInPreview={onOpenInPreview}
                onManageModels={onManageModels}
                onForkMessage={sessionId && !isGenerating ? onForkMessage : null}
                onRetryModelFailure={onRetryModelFailure}
                t={t}
              />
            ))}
            <ConversationTodoList active={isGenerating} t={t} todos={todos} />
          </>
        ) : (
          <NewConversationWelcome
            onPromptSelect={onPromptSelect}
            workspacePath={workspacePath}
            modelReadinessKind={modelReadinessKind}
            onConfigureModel={onConfigureModel}
          />
        )}
        </div>
      </ScrollFadeContainer>
        {showJumpToLatest && messages.length > 0 && (
          <button
            type="button"
            data-testid="chat-jump-latest"
            onClick={scrollToBottom}
            className="chat-chrome-button absolute bottom-2.5 left-1/2 z-10 inline-flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-pill border border-ink/15 bg-paper px-3 text-xs font-medium text-ink-soft shadow-[0_6px_20px_rgb(var(--color-shadow-rgb)/0.14),0_1px_3px_rgb(var(--color-shadow-rgb)/0.08)] hover:border-ink/25 hover:bg-surface hover:text-ink"
            title={t('chatMessages.backToBottom')}
            aria-label={t('chatMessages.backToBottom')}
          >
            <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.85} aria-hidden="true" />{t('chatMessages.backToBottom')}
          </button>
        )}
      <ChatMiniTimeline
        activeTurnIndex={activeTurnIndex}
        messages={messages}
        onSelectTurn={scrollToTurn}
        t={t}
      />
    </div>
  )
}
