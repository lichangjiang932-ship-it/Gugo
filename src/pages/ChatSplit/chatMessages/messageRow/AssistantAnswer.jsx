import MarkdownRenderer from '../../../../components/MarkdownRenderer.jsx'
import ChoicePicker from '../../../../components/ChoicePicker.jsx'
import { hasChoices } from '../../../../lib/choices.js'
import {
  artifactReferenceOpenPayload,
  findArtifactReferenceByHref,
  findArtifactReferenceByLocalPath,
  resolveDeliveryArtifacts,
} from '../../../../lib/artifactReferences.js'
import { findArtifactReferenceBySupersededArtifactHref } from '../../../../lib/artifactReferencePath.js'
import { localFileOpenPayload } from '../../../../lib/localFileReferences.js'
import {
  getVisibleModelErrorMessage,
  getVisibleTurnClarification,
  isPermanentFailedRetryRejectionFailure,
} from '../../../../lib/chatFlowGuards.js'
import { ArtifactReferenceLinks } from '../ArtifactCards.jsx'
import ActivityStream from '../ActivityStream.jsx'
import {
  ExecutionDisclosure,
  TimelineSegments,
} from './ExecutionTimeline.jsx'
import {
  ModelSetupFailureCard,
  RuntimeRecoveryCard,
} from './FailureCards.jsx'
import { failurePresentation } from './failurePresentation.js'
import { incompleteCardExplainsStop, isBudgetStop, reasoningStopDetail, savedDiagnosticSummary, savedIncompleteSummary } from './incompleteTaskPresentation.js'
import { buildAgentRounds, toAgentRoundList } from '../../../../lib/agentRounds.js'
import AgentRoundList from './AgentRoundList.jsx'
import AnswerNavigator from './AnswerNavigator.jsx'

export default function AssistantAnswer({
  artifactPreview,
  artifactReferences,
  inlineArtifactReferences,
  canPresentDeliverables,
  completionSummary = '',
  deliveryArtifacts,
  execution,
  hideCancelledFallback = false,
  failureDiagnostic = null,
  isCurrentStreamingMessage,
  isMessageComplete,
  msg,
  workspacePath = '',
  onManageModels,
  onOpenArtifact,
  retainedLocalFileReferences,
  showArtifactPreview,
  t,
  verifiedLocalFileReferences,
}) {
  const inlineFileReferences = inlineArtifactReferences || artifactReferences
  const openInlineArtifact = (href) => {
    const reference = findArtifactReferenceByHref(inlineFileReferences, href)
      || findArtifactReferenceByLocalPath(inlineFileReferences, href)
      || findArtifactReferenceBySupersededArtifactHref(inlineFileReferences, href)
    if (!reference) return false
    onOpenArtifact?.(
      localFileOpenPayload(reference)
        || artifactReferenceOpenPayload(reference, reference.sourceMessageId || msg.id),
    )
    return true
  }
  const openToolArtifact = (reference) => {
    const payload = artifactReferenceOpenPayload(reference, msg.id)
    if (!payload) return false
    onOpenArtifact?.(payload)
    return true
  }
  const { hasStructuredOutcome, presentation, sections, hasExecution, preExecutionFailure } = execution
  const recoveryBlocked = msg.meta?.serverRecoveryBlocked === true
    && msg.meta?.serverConnectionState === 'blocked'
  const genericRecoveryBlocked = recoveryBlocked
    && !String(msg.meta?.serverRecoveryKind || '').trim()
  const hasStructuredFailure = hasStructuredOutcome
    && msg.meta?.serverFailure
    && typeof msg.meta.serverFailure === 'object'
  const hasIncompleteFailure = msg.meta?.failed === true
    && String(msg.meta?.serverFailure?.code || '').trim().toUpperCase() === 'TURN_INCOMPLETE'
  // A report marker with an empty body is not an answer. Treating it as one
  // folded the steps away *and* left the top level blank, so the message said
  // nothing at all; an empty body counts as "no report" and the steps stand in.
  const hasReport = sections.hasMarkers && sections.reportFound && Boolean(sections.report.trim())
  // Three cases, and each one is deliberate:
  //   markers + report  -> top level is the report, steps are folded.
  //   markers, no report -> the model wrote only steps, so the steps *are* the
  //     answer: keep them open instead of showing raw `【Thought】` as prose.
  //   no markers        -> unchanged legacy rendering (the whole answer).
  const report = hasReport ? sections.report : (sections.hasMarkers ? '' : presentation.answer)
  // Some snapshots store a client status as the whole message. Let the card
  // localize that status, but never discard authored text that quotes it.
  const noticeDiagnostic = hideCancelledFallback && failureDiagnostic
  const budgetNotice = hideCancelledFallback && (isBudgetStop(msg.meta?.serverFailure) || Boolean(reasoningStopDetail(msg)))
  const reportText = budgetNotice || (failureDiagnostic && savedDiagnosticSummary(report, failureDiagnostic)) ? '' : report
  const keepStepsOpen = sections.trajectory.length ? !hasReport : presentation.hasPublicNarration
    || msg.meta?.toolCalls?.some(call => call.name === 'manage_todos' && call.status === 'success')
  // The process is presented as the loop it describes — one-line steps, each
  // opening onto its own body — with every real call inside the round that asked
  // for it, and calls the narrative never mentioned following at the end. Only a
  // message with neither a narrative nor a recorded call falls back to the plain
  // timeline — see lib/agentRounds.js.
  const recordedCalls = presentation.execution
    .filter((segment) => segment.kind === 'tools')
    .flatMap((segment) => (Array.isArray(segment.calls) ? segment.calls : []))
  const pairsNarrative = buildAgentRounds({ trajectory: sections.trajectory, toolCalls: recordedCalls })
  const rounds = pairsNarrative ? toAgentRoundList(pairsNarrative.steps, pairsNarrative.leftoverCalls) : null
  const legacySummary = !noticeDiagnostic && !isCurrentStreamingMessage && !recoveryBlocked
    && !msg.meta?.paused && !msg.meta?.cancelled && !msg.meta?.interrupted
    && (!msg.meta?.serverFailure || hasIncompleteFailure)
    ? savedIncompleteSummary(msg.content) : ''
  const { modelSetupFailure, runtimeRestartRequired } = failurePresentation(msg)
  const failedRetryRejection = hasStructuredFailure
    && isPermanentFailedRetryRejectionFailure(msg)
  const failedRetryRejectionDetail = failedRetryRejection
    ? getVisibleModelErrorMessage(msg, t)
    : ''
  // serverPartialText is authoritative model-authored output for structured
  // failed, interrupted, paused, cancelled, and recovery-blocked turns.
  // Derive missing presentation copy at render time so reloads and language
  // changes never treat server-localized error prose as assistant output.
  const visibleAnswer = (reportText
    ? (failedRetryRejectionDetail && !reportText.includes(failedRetryRejectionDetail)
        ? `${reportText}\n\n${failedRetryRejectionDetail}`
        : reportText)
    : failedRetryRejectionDetail)
    || (msg.meta?.paused === true
      ? getVisibleTurnClarification(msg.meta?.serverClarification, t)
      : '')
    || (msg.meta?.cancelled === true && !hideCancelledFallback
      ? t('chat.serverTurn.cancelled')
      : ((!recoveryBlocked && (msg.meta?.failed === true || msg.meta?.interrupted === true)) || genericRecoveryBlocked)
        && hasStructuredFailure
        && !noticeDiagnostic
        && !budgetNotice
        && !incompleteCardExplainsStop(msg.meta.serverFailure)
        && String(msg.meta.serverFailure?.incompleteReason || '').trim().toLowerCase() !== 'model_request_outcome_unknown'
        ? getVisibleModelErrorMessage(msg, t)
        : '')
  const incompleteSummary = completionSummary || legacySummary
    || (isMessageComplete && hasIncompleteFailure && !hideCancelledFallback
      ? (reportText ? savedIncompleteSummary(reportText) || t('chatMessages.replyPartiallyCompleted') : visibleAnswer)
      : '')
  const hasPartialAnswer = reportText && typeof msg.meta?.serverPartialText === 'string' && msg.meta.serverPartialText.trim()
  const showAnswer = visibleAnswer && (hasPartialAnswer || (!runtimeRestartRequired && !modelSetupFailure))
    && (!incompleteSummary || ((hasPartialAnswer || (hasIncompleteFailure && reportText))
      && !savedIncompleteSummary(visibleAnswer) && visibleAnswer !== incompleteSummary))
  // A completed turn that would otherwise render nothing at all — no answer text
  // and nothing folded away either. Saying so beats a message box that looks
  // like it lost the reply. When there *are* steps, they are shown instead and
  // this notice stays out of the way.
  const emptyAnswerNotice = !visibleAnswer && !hasExecution && isMessageComplete
    && !recoveryBlocked && !hasStructuredFailure
    && !modelSetupFailure && !runtimeRestartRequired && !preExecutionFailure && !hideCancelledFallback
    ? t('chat.serverTurn.emptyAnswer')
    : ''

  return (
    <>
      <div data-message-body="true">
        {!preExecutionFailure && hasExecution && (
          <ExecutionDisclosure
            hasExecution={hasExecution}
            msg={msg}
            running={isCurrentStreamingMessage}
            preserveNarration={keepStepsOpen}
            t={t}
          >
            {rounds ? (
              // The loop: one line per step, each opening onto its own body, with
              // every real call inside the round that asked for it.
              <AgentRoundList
                artifacts={inlineFileReferences}
                onLinkClick={openInlineArtifact}
                onOpenArtifact={openToolArtifact}
                rounds={rounds}
                workspacePath={workspacePath}
                t={t}
              />
            ) : (
              <TimelineSegments
                artifacts={inlineFileReferences}
                onLinkClick={openInlineArtifact}
                onOpenArtifact={openToolArtifact}
                segments={presentation.execution}
                streaming={isCurrentStreamingMessage}
                workspacePath={workspacePath}
              />
            )}
            {isCurrentStreamingMessage && <ActivityStream msg={msg} />}
          </ExecutionDisclosure>
        )}
        {showAnswer && (
          <div className="chat-assistant-answer">
            {!isCurrentStreamingMessage && /^#{1,3}\s/mu.test(visibleAnswer) && <AnswerNavigator t={t} />}
            <MarkdownRenderer
              artifactReferences={inlineFileReferences}
              streaming={isCurrentStreamingMessage}
              onLinkClick={openInlineArtifact}
            >
              {visibleAnswer}
            </MarkdownRenderer>
          </div>
        )}
        {runtimeRestartRequired ? (
          <RuntimeRecoveryCard msg={msg} t={t} />
        ) : modelSetupFailure ? (
          <ModelSetupFailureCard msg={msg} summary={completionSummary} onManageModels={onManageModels} t={t} />
        ) : (
          <>
            {incompleteSummary ? (
              <p className="chat-assistant-answer chat-answer-incomplete text-sm text-danger" data-testid="incomplete-task-notice" role="alert">{incompleteSummary}</p>
            ) : emptyAnswerNotice && (
              <p className="chat-assistant-answer chat-answer-empty" data-testid="assistant-empty-answer">
                {emptyAnswerNotice}
              </p>
            )}
          </>
        )}
      </div>
      {hasChoices(msg.content) && isMessageComplete && (
        <ChoicePicker
          text={msg.content}
          onChoose={(id, title) => window.dispatchEvent(new CustomEvent('choice-selected', {
            detail: { messageId: msg.id, choiceId: id, choiceTitle: title },
          }))}
        />
      )}
      {canPresentDeliverables && (showArtifactPreview || resolveDeliveryArtifacts(msg.meta).length > 0 || verifiedLocalFileReferences.length > 0 || retainedLocalFileReferences.length > 0) && (
        <ArtifactReferenceLinks
          collapseByDefault
          deliveryArtifacts={deliveryArtifacts}
          msg={msg}
          preview={artifactPreview}
          onOpen={onOpenArtifact}
          referenceContent={runtimeRestartRequired || modelSetupFailure ? '' : (showAnswer ? visibleAnswer : incompleteSummary)}
          retainedLocalFileReferences={retainedLocalFileReferences}
          verifiedLocalFileReferences={verifiedLocalFileReferences}
        />
      )}
    </>
  )
}
