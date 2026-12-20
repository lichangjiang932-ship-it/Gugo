import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react'
import { ChevronDown } from 'lucide-react'
import { useT } from '../../i18n/I18nProvider.jsx'
import { messageIndexForTurn, subscribeRevealTurn } from '../../lib/chatMessageSignals.js'
import { buildPriorSessionArtifactReferences } from '../../lib/sessionArtifactReferences.js'
import MessageRow from './chatMessages/MessageRow.jsx'
import { MessageForkScope } from './chatMessages/messageRow/MetaActions.jsx'
import ChatMiniTimeline from './chatMessages/ChatMiniTimeline.jsx'
import NewConversationWelcome from './chatMessages/NewConversationWelcome.jsx'
import ScrollFadeContainer from '../../components/ui/ScrollFadeContainer.jsx'
import useSessionHistory from './chatMessages/useSessionHistory.js'
import useChatMessageViewport, { routeMessageTarget } from './chatMessages/useChatMessageViewport.js'

// The parent recreates these handlers when the composer or live output changes.
// Give memoized rows stable event handlers, never callbacks from an uncommitted render.
// Absence remains visible to the row so unavailable actions cannot be triggered.
function useRowAction(action) {
  const latest = useRef(action)
  useLayoutEffect(() => {
    latest.current = action
    return () => { latest.current = undefined }
  }, [action])
  const invoke = useCallback((...args) => latest.current?.(...args), [])
  return typeof action === 'function' ? invoke : action
}

// Each row receives only the trusted references strictly BEFORE its own message.
// Reuse those snapshots for the unchanged immutable prefix. A streaming tail
// cannot change its own prior references, and scope changes discard the cache.
function priorReferenceSelector(ownerScope, sessionId) {
  let previous = []
  let references = []
  return (messages) => {
    const limit = Math.min(previous.length, messages.length)
    let firstChange = 0
    while (firstChange < limit && previous[firstChange] === messages[firstChange]) firstChange++
    if (messages.length === previous.length && firstChange >= messages.length - 1) return references
    const next = buildPriorSessionArtifactReferences(messages, { ownerScope, sessionId })
    references = next.map((value, index) => index <= firstChange && index < limit ? references[index] : value)
    previous = messages
    return references
  }
}

function useRevealTurn(messages, revealMessage, revealTurn) {
  useImperativeHandle(revealMessage, () => revealTurn, [revealTurn])
  useEffect(() => subscribeRevealTurn((turnId) => {
    const index = messageIndexForTurn(messages, turnId)
    if (index >= 0) revealTurn(index)
  }), [messages, revealTurn])
}

export default function ChatMessages({
  messages,
  sessionId,
  recoveryOwnerScope,
  workspacePath = '',
  onSideEffectResolved,
  workbenchMessage,
  isGenerating = false,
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
  welcomeDraft,
  projectHistory,
  revealMessage,
  draftVersion,
  routeHash = '',
  modelReadinessKind = '',
  onConfigureModel,
}) {
  const { t, lang } = useT()
  const target = routeMessageTarget(routeHash)
  const { remaining, load } = useSessionHistory({
    sessionId, needFull: Boolean(target && !messages.some(message => message.id === target.messageId)),
  })
  const viewport = useChatMessageViewport({ messages, routeHash, loadHistory: remaining ? load : null })
  useRevealTurn(messages, revealMessage, viewport.scrollToTurn)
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
    ? messages.findLast((message) => message?.role === 'assistant')?.id
    : null
  const selectReferences = useMemo(
    () => priorReferenceSelector(recoveryOwnerScope, sessionId),
    [recoveryOwnerScope, sessionId],
  )
  const priorArtifactReferencesByIndex = useMemo(
    () => selectReferences(messages),
    [messages, selectReferences],
  )
  const rowActions = {
    onSideEffectResolved: useRowAction(onSideEffectResolved),
    onAuthorizeDirectoryRequest: useRowAction(onAuthorizeDirectoryRequest),
    onRejectDirectoryRequest: useRowAction(onRejectDirectoryRequest),
    onAnswerClarification: useRowAction(onAnswerClarification),
    onExpandCompaction: useRowAction(onExpandCompaction),
    onOpenArtifact: useRowAction(onOpenArtifact),
    onOpenInPreview: useRowAction(onOpenInPreview),
    onManageModels: useRowAction(onManageModels),
    onForkMessage: useRowAction(onForkMessage),
    onRetryModelFailure: useRowAction(onRetryModelFailure),
  }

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
        {messages.length > 0 || remaining > 0 ? (
          <>
            {(hiddenCount > 0 || remaining > 0) && (
              <div className="flex flex-col items-center gap-1 py-1 text-xs text-ink-fade tabular-nums">
                <button type="button" onClick={loadEarlierMessages} className="chat-chrome-button rounded-pill border border-ink-fade/40 bg-paper px-3 py-1.5 text-ink-soft hover:border-accent/50 hover:text-ink">
                  {t('chatWindow.loadEarlier')}
                </button>
                <span>{t('chatWindow.olderHidden', { count: hiddenCount + remaining })}</span>
              </div>
            )}
            <MessageForkScope enabled={Boolean(sessionId) && !isGenerating}>
              {visibleMessages.map((msg, index) => (
                <MessageRow
                  {...rowActions}
                  key={msg.id ?? hiddenCount + index}
                  msg={msg}
                  priorArtifactReferences={priorArtifactReferencesByIndex[hiddenCount + index]}
                  sessionId={sessionId}
                  workspacePath={workspacePath}
                  recoveryOwnerScope={recoveryOwnerScope}
                  rowKey={msg.id ?? hiddenCount + index}
                  turnIndex={hiddenCount + index}
                  generatingMessageId={generatingMessageId != null && msg.id === generatingMessageId ? generatingMessageId : null}
                  lang={lang}
                  isForkingMessage={msg.id === forkingMessageId}
                  t={t}
                />
              ))}
            </MessageForkScope>
          </>
        ) : (
          <NewConversationWelcome
            key={JSON.stringify([workspacePath, draftVersion])}
            projectHistory={projectHistory} draft={welcomeDraft}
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
