import { memo, useCallback, useMemo, useRef } from 'react'
import { useRecordBrowserOutput } from '../../../lib/browserOutputTiming.js'
import CompactionPill from '../../../components/CompactionPill.jsx'
import { shouldCollapseArtifactPreview } from '../../../lib/artifactPreview.js'
import {
  artifactHasInlineReference,
  buildMessageArtifactPreview,
  buildServerArtifactReferences,
  resolveDeliveryArtifacts,
} from '../../../lib/artifactReferences.js'
import {
  buildReferencedLocalFileReferences,
  buildRetainedLocalFileReferences,
  buildVerifiedLocalFileReferences,
  mergeArtifactReferences,
} from '../../../lib/localFileReferences.js'
import {
  EMPTY_SESSION_ARTIFACT_REFERENCES,
  mergeInlineArtifactReferences,
} from '../../../lib/sessionArtifactReferences.js'
import { splitUserSkillCommand } from './messageContent.js'
import { buildAttachmentPreviewArtifact } from '../../../lib/attachmentPreview.js'
import {
  artifactTypeForSkill,
  isModelPreExecutionFailure,
  isPreExecutionFailure,
} from '../../../lib/chatFlowGuards.js'
import { UiContributionSlot } from '../../../plugins/uiContributionRegistry.js'
import {
  isModelRequestOutcomeUnknownRecoveryKind,
  isSideEffectOutcomeUnknownRecoveryKind,
} from '../../../lib/turnClient/turnEventDispatch.js'
import AssistantAnswer from './messageRow/AssistantAnswer.jsx'
import CollapsedArtifactContent from './messageRow/CollapsedArtifactContent.jsx'
import { SideEffectRecoveryCard } from './messageRow/FailureCards.jsx'
import InlineSideEffectRecoveryCard from './messageRow/InlineSideEffectRecoveryCard.jsx'
import IncompleteTaskNotice from './messageRow/IncompleteTaskNotice.jsx'
import { compactVerificationSummary, normalizeIncompleteReasonCode } from './messageRow/incompleteTaskPresentation.js'
import { turnFailureDiagnostic } from '../../../lib/turnFailureDiagnostics.js'
import { assistantExecutionPresentation, executionClock } from './messageRow/timelinePresentation.js'
import { AssistantMeta, UserMeta } from './messageRow/MetaActions.jsx'
import { InlineDirectoryRequestCard, UserBubble } from './messageRow/UserBubble.jsx'
import InlineClarificationCard from './messageRow/InlineClarificationCard.jsx'
import { isPausedClarificationMessage, isPausedDirectoryMessage } from '../chatDirectoryDecisions.js'

function deriveMessageReferences({
  msg,
  priorArtifactReferences,
  canPresentManagedDeliverables,
  canPresentLocalFiles,
}) {
  const resolvedDeliveryArtifacts = resolveDeliveryArtifacts(msg.meta)
  const deliveryArtifacts = canPresentManagedDeliverables ? resolvedDeliveryArtifacts : []
  const artifactPreview = deliveryArtifacts.length > 0 ? buildMessageArtifactPreview(msg) : null
  const showArtifactPreview = !!artifactPreview && canPresentManagedDeliverables
  const serverArtifactReferences = canPresentManagedDeliverables
    ? buildServerArtifactReferences({
        artifacts: deliveryArtifacts,
        content: String(msg.meta?.artifactSource || msg.content || ''),
        messageId: msg.id,
        preview: artifactPreview,
      })
    : []
  const verifiedLocalFileReferences = canPresentLocalFiles
    ? buildVerifiedLocalFileReferences({
        toolCalls: msg.meta?.toolCalls,
        verifiedLocalFiles: msg.meta?.verifiedLocalFiles,
        messageId: msg.id,
        turnId: msg.meta?.serverTurnId,
      })
    : []
  const retainedLocalFileReferences = canPresentLocalFiles
    ? buildRetainedLocalFileReferences({
        toolCalls: msg.meta?.toolCalls,
        retainedLocalFiles: msg.meta?.retainedLocalFiles,
        messageId: msg.id,
        turnId: msg.meta?.serverTurnId,
      })
    : []
  const referencedLocalFileReferences = canPresentLocalFiles
    ? buildReferencedLocalFileReferences({
        referencedLocalFiles: msg.meta?.referencedLocalFiles,
        messageId: msg.id,
        toolCalls: msg.meta?.toolCalls,
        turnId: msg.meta?.serverTurnId,
      })
    : []
  const artifactReferences = mergeArtifactReferences({
    serverReferences: serverArtifactReferences,
    verifiedLocalFileReferences,
    retainedLocalFileReferences,
  })
  const inlineArtifactReferences = mergeInlineArtifactReferences({
    currentReferences: artifactReferences,
    priorReferences: priorArtifactReferences,
    referencedLocalFileReferences,
    currentMessage: msg,
  })
  return {
    deliveryArtifacts,
    artifactPreview,
    showArtifactPreview,
    verifiedLocalFileReferences,
    retainedLocalFileReferences,
    artifactReferences,
    inlineArtifactReferences,
  }
}

function AcceptanceReport({ items, t }) {
  if (!Array.isArray(items) || !items.length) return null
  const passed = items.filter(item => item.status === 'passed').length
  return (
    <details className="my-2 text-xs text-muted">
      <summary className="cursor-pointer">{t('chatMessages.acceptanceReport')} {passed}/{items.length}</summary>
      <ul className="mt-2 space-y-1">
        {items.map((item, index) => (
          <li key={`${item.id}-${index}`} className="flex gap-2">
            <span className={item.status === 'failed' ? 'shrink-0 text-danger' : 'shrink-0'}>
              {t(`chatMessages.acceptanceStatus.${item.status}`)}
            </span>
            <span className="min-w-0 break-words">{item.description || item.id}</span>
          </li>
        ))}
      </ul>
    </details>
  )
}

function MessageRow({
  msg,
  priorArtifactReferences = EMPTY_SESSION_ARTIFACT_REFERENCES,
  sessionId,
  workspacePath = '',
  recoveryOwnerScope,
  onSideEffectResolved,
  rowKey,
  turnIndex,
  generatingMessageId,
  isForkingMessage = false,
  lang,
  onExpandCompaction,
  onAuthorizeDirectoryRequest,
  onRejectDirectoryRequest,
  onAnswerClarification,
  onOpenArtifact,
  onOpenInPreview,
  onManageModels,
  onForkMessage,
  onRetryModelFailure,
  t,
}) {
  const serverClarification = msg.meta?.serverClarification
  const isDirectoryRequest = isPausedDirectoryMessage(msg)
  const isClarificationRequest = isPausedClarificationMessage(msg)
  const directoryRequestKey = [
    msg.meta?.serverTurnId || '',
    msg.meta?.serverLastSequence ?? '',
    serverClarification?.timestamp ?? '',
    serverClarification?.suggested_path || serverClarification?.suggestedPath || '',
    serverClarification?.access_mode || serverClarification?.accessMode || '',
  ].join(':')
  const hasTerminalOutcome = msg.meta?.failed === true
    || msg.meta?.cancelled === true
    || msg.meta?.interrupted === true
    || msg.meta?.paused === true
    || msg.meta?.serverConnectionState === 'blocked'
  const isCurrentStreamingMessage = msg.meta?.streaming === true
    || (msg.meta?.streaming == null && msg.id === generatingMessageId)
  const outputRef = useRef(null)
  useRecordBrowserOutput(outputRef, msg, isCurrentStreamingMessage, recoveryOwnerScope, sessionId)
  const isMessageComplete = !isCurrentStreamingMessage
  const isSuspendedTurn = msg.meta?.interrupted === true || msg.meta?.paused === true
  const canPresentManagedDeliverables = isMessageComplete
    && msg.meta?.failed !== true
    && !isSuspendedTurn
  const canPresentLocalFiles = isMessageComplete
    || isSuspendedTurn
    || msg.meta?.failed === true
  const canPresentDeliverables = canPresentManagedDeliverables || canPresentLocalFiles
  const {
    deliveryArtifacts,
    artifactPreview,
    showArtifactPreview,
    verifiedLocalFileReferences,
    retainedLocalFileReferences,
    artifactReferences,
    inlineArtifactReferences,
  } = useMemo(() => deriveMessageReferences({
    msg,
    priorArtifactReferences,
    canPresentManagedDeliverables,
    canPresentLocalFiles,
  }), [msg, priorArtifactReferences, canPresentManagedDeliverables, canPresentLocalFiles])
  const expectsFileReceipt = Boolean(
    String(msg.meta?.artifactType || '').trim() || artifactTypeForSkill(msg.meta?.skillId),
  )
  const hasInlineArtifactReference = useMemo(() => artifactReferences.some((reference) => (
    artifactHasInlineReference(msg.content, reference, artifactReferences)
  )), [artifactReferences, msg.content])
  const collapseArtifact = isMessageComplete
    && showArtifactPreview
    && !hasInlineArtifactReference
    && shouldCollapseArtifactPreview(artifactPreview, {
      content: msg.content,
      artifactSource: msg.meta?.artifactSource,
    })
  const execution = msg.role === 'assistant' && !collapseArtifact
    ? assistantExecutionPresentation(msg, isCurrentStreamingMessage)
    : null
  const showsExecutionElapsed = Boolean(execution?.hasExecution && !execution.preExecutionFailure
    && executionClock(msg, isCurrentStreamingMessage).hasElapsedTime)
  const userSkillCommand = msg.role === 'user' ? splitUserSkillCommand(msg.content) : null
  const openArtifactFallback = useCallback((artifact) => {
    if (artifact?.preview) onOpenInPreview?.(msg, artifact.preview)
  }, [msg, onOpenInPreview])
  const openArtifact = onOpenArtifact || openArtifactFallback
  const showSideEffectRecoveryCard = msg.role === 'assistant'
    && msg.meta?.serverRecoveryBlocked === true
    && isSideEffectOutcomeUnknownRecoveryKind(msg.meta?.serverRecoveryKind)
    && msg.meta?.serverConnectionState === 'blocked'
  const showModelRequestRecoveryCard = msg.role === 'assistant'
    && msg.meta?.serverRecoveryBlocked === true
    && isModelRequestOutcomeUnknownRecoveryKind(msg.meta?.serverRecoveryKind)
    && msg.meta?.serverConnectionState === 'blocked'
  const serverFailure = msg.meta?.serverFailure
  const failureDiagnostic = turnFailureDiagnostic(serverFailure, '', msg.meta)
  const hasFileOrVerificationEvidence = verifiedLocalFileReferences.length > 0
    || retainedLocalFileReferences.length > 0
    || (Array.isArray(serverFailure?.taskVerification?.checks) && serverFailure.taskVerification.checks.length > 0)
  const hasIncompleteEvidence = Boolean(failureDiagnostic)
    || expectsFileReceipt
    || verifiedLocalFileReferences.length > 0
    || retainedLocalFileReferences.length > 0
    || Boolean(normalizeIncompleteReasonCode(serverFailure?.incompleteReason))
    || (Array.isArray(serverFailure?.missingRequirements)
      && serverFailure.missingRequirements.length > 0)
    || (Array.isArray(serverFailure?.taskVerification?.checks)
      && serverFailure.taskVerification.checks.length > 0)
  const genericBlockedWithoutPartialText = msg.meta?.serverRecoveryBlocked === true
    && msg.meta?.serverConnectionState === 'blocked'
    && !showSideEffectRecoveryCard
    && !showModelRequestRecoveryCard
    && !String(msg.meta?.serverPartialText || '').trim()
  const isUserPaused = msg.meta?.paused === true
    && String(serverClarification?.reason_code || serverClarification?.reasonCode || '').trim().toLowerCase() === 'user_paused'
  const showIncompleteTaskNotice = msg.role === 'assistant'
    && !showSideEffectRecoveryCard
    && !showModelRequestRecoveryCard
    && !(isUserPaused && msg.meta?.failed !== true)
    && (!genericBlockedWithoutPartialText || hasFileOrVerificationEvidence || failureDiagnostic)
    && hasTerminalOutcome
    && (msg.meta?.serverConnectionState === 'blocked' || hasIncompleteEvidence)
    && msg.meta?.serverConnectionState !== 'reconnecting'
    && (msg.meta?.serverConnectionState === 'blocked' || !isPreExecutionFailure(msg))

  const hasStructuredVerificationChecks = Array.isArray(serverFailure?.taskVerification?.checks)
    && serverFailure.taskVerification.checks.length > 0
  const compactIncomplete = showIncompleteTaskNotice
    && !failureDiagnostic
    && !showSideEffectRecoveryCard && !showModelRequestRecoveryCard
    && !hasStructuredVerificationChecks
    && msg.meta?.cancelled !== true && msg.meta?.paused !== true && msg.meta?.interrupted !== true
    && msg.meta?.serverConnectionState !== 'blocked'
    && (!serverFailure?.incompleteReason || serverFailure.incompleteReason === 'post_mutation_verification_missing')

  const explicitProviderFailureSummary = (() => {
    if (!hasTerminalOutcome) return ''
    if (failureDiagnostic) return ''
    const code = String(serverFailure?.code || '').trim().toUpperCase()
    const status = Number(serverFailure?.status)
    if (code === 'MODEL_INSUFFICIENT_BALANCE' || status === 402) return t('errors.modelInsufficientBalance')
    if (code === 'MODEL_RATE_LIMITED' || status === 429) return t('errors.modelRateLimited')
    if (code === 'MODEL_AUTH_FAILED' || status === 401 || status === 403) return t('errors.modelAuthenticationFailed')
    if (code === 'MODEL_ENDPOINT_NOT_FOUND' || status === 404) return t('errors.modelEndpointNotFound')
    if (code === 'MODEL_CONTEXT_LIMIT') return t('errors.modelContextLimit')
    if (code === 'MODEL_NOT_LOADED') return t('errors.modelNotLoaded')
    if (code === 'MODEL_ENDPOINT_TIMEOUT' || code === 'MODEL_FIRST_TOKEN_TIMEOUT' || status === 408) return t('errors.modelEndpointTimeout')
    if (code === 'MODEL_ENDPOINT_UNREACHABLE') return t('errors.modelEndpointUnavailable')
    if (code === 'MODEL_REQUEST_REJECTED' || status === 400 || status === 422) return t('errors.modelRequestRejected')
    if (code === 'MODEL_UPSTREAM_ERROR' || (Number.isInteger(status) && status >= 500 && status <= 599)) {
      return Number.isInteger(status) && status >= 500
        ? t('errors.modelUpstreamHttpError', { status })
        : t('errors.modelUpstreamError')
    }
    return ''
  })()

  return (
    <div
      key={rowKey}
      id={msg.id ? `message-${msg.id}` : undefined}
      data-chat-message-index={turnIndex}
      data-chat-turn-index={msg.role === 'user' ? turnIndex : undefined}
      ref={outputRef}
      data-message-role={msg.role}
      className={`group/message flex w-full py-0.5 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
    >
      <div className={collapseArtifact
        ? 'w-full max-w-[780px]'
        : msg.role === 'assistant'
          ? 'chat-assistant-message w-full max-w-[780px] text-body leading-[1.65]'
          : 'flex max-w-[min(620px,72%)] flex-col items-end'}>
        {msg.role === 'assistant' ? (
          collapseArtifact ? (
            <CollapsedArtifactContent
              artifactReferences={artifactReferences}
              artifactPreview={artifactPreview}
              deliveryArtifacts={deliveryArtifacts}
              msg={msg}
              onOpenArtifact={openArtifact}
              t={t}
              retainedLocalFileReferences={retainedLocalFileReferences}
              verifiedLocalFileReferences={verifiedLocalFileReferences}
            />
          ) : (
            <AssistantAnswer
              completionSummary={explicitProviderFailureSummary || (compactIncomplete ? compactVerificationSummary(serverFailure, t) : '')}
              execution={execution}
              hideCancelledFallback={showIncompleteTaskNotice && !(genericBlockedWithoutPartialText && failureDiagnostic)}
              failureDiagnostic={hasTerminalOutcome ? failureDiagnostic : null}
              artifactPreview={artifactPreview}
              artifactReferences={artifactReferences}
              inlineArtifactReferences={inlineArtifactReferences}
              canPresentDeliverables={canPresentDeliverables}
              deliveryArtifacts={deliveryArtifacts}
              isCurrentStreamingMessage={isCurrentStreamingMessage}
              isMessageComplete={isMessageComplete}
              msg={msg}
              workspacePath={workspacePath}
              onManageModels={onManageModels}
              onOpenArtifact={openArtifact}
              showArtifactPreview={showArtifactPreview}
              t={t}
              retainedLocalFileReferences={retainedLocalFileReferences}
              verifiedLocalFileReferences={verifiedLocalFileReferences}
            />
          )
        ) : (
          <UserBubble
            attachments={msg.attachments}
            command={userSkillCommand}
            content={msg.content}
            onOpenAttachment={(attachment) => {
              const artifact = buildAttachmentPreviewArtifact(attachment, { messageId: msg.id })
              if (artifact) openArtifact(artifact)
            }}
            t={t}
          />
        )}
        {msg.role === 'assistant' && isMessageComplete && (
          <AcceptanceReport items={msg.meta?.acceptanceReport} t={t} />
        )}
        {showSideEffectRecoveryCard ? (
          <InlineSideEffectRecoveryCard sessionId={sessionId} msg={msg} ownerScope={recoveryOwnerScope}
            onResolved={onSideEffectResolved} t={t} />
        ) : showModelRequestRecoveryCard ? (
          <SideEffectRecoveryCard
            modelRequest
            msg={msg}
            sessionId={sessionId}
            t={t}
          />
        ) : null}
        {msg.role === 'assistant' && isDirectoryRequest && (
          <InlineDirectoryRequestCard
            key={directoryRequestKey}
            msg={msg}
            onAuthorize={onAuthorizeDirectoryRequest}
            sessionId={sessionId}
            ownerScope={recoveryOwnerScope}
            onReject={onRejectDirectoryRequest}
            t={t}
          />
        )}
        {msg.role === 'assistant' && isClarificationRequest && (
          <InlineClarificationCard
            msg={msg}
            sessionId={sessionId}
            onAnswer={onAnswerClarification}
            t={t}
          />
        )}
        {msg.role === 'user' && (
          <UserMeta
            forking={isForkingMessage}
            lang={lang}
            msg={msg}
            onForkMessage={onForkMessage}
            t={t}
          />
        )}
        {msg.role === 'assistant' && (
          <AssistantMeta
            forking={isForkingMessage}
            isCurrentStreamingMessage={isCurrentStreamingMessage}
            lang={lang}
            msg={msg}
            onForkMessage={onForkMessage}
            onRetryModelFailure={isModelPreExecutionFailure(msg) ? onRetryModelFailure : null}
            sessionId={sessionId}
            showArtifactPreview={showArtifactPreview}
            showsExecutionElapsed={showsExecutionElapsed}
            t={t}
          />
        )}
        {showIncompleteTaskNotice && (
          <IncompleteTaskNotice
            summaryShown={compactIncomplete || Boolean(explicitProviderFailureSummary) || Boolean(genericBlockedWithoutPartialText && failureDiagnostic)}
            showReasonInDetails={compactIncomplete}
            expectsFileReceipt={expectsFileReceipt}
            msg={msg}
            retainedCount={retainedLocalFileReferences.length}
            t={t}
            verifiedCount={verifiedLocalFileReferences.length}
          />
        )}
        {msg.role === 'assistant' && (
          <UiContributionSlot
            slot="conversation-node"
            context={{ msg, isCurrentStreamingMessage, isMessageComplete, onOpenArtifact: openArtifact, t }}
          />
        )}
        {msg.role === 'assistant' && msg.meta?.type === 'context_summary' && (
          <div className="mt-3 border-t border-ink/10 pt-2 text-xs text-ink-fade">
            <CompactionPill count={msg.meta.compressedCount || 0} archiveId={msg.meta.archiveId || msg.meta.compactionArchiveId} onExpand={onExpandCompaction} />
          </div>
        )}
      </div>
    </div>
  )
}

export default memo(MessageRow)
