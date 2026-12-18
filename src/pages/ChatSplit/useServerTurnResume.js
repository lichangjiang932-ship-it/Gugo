import { useEffect } from 'react'
import { appendServerArtifact } from '../../lib/serverArtifactRevisions.js'
import { createBufferedTurnActivityDispatcher, dispatchTurnEvent, runServerTurn } from '../../lib/turnClient.js'
import { getServerTurn } from '../../lib/turnClient/turnRequests.js'
import {
  createTurnFailureError,
  isModelRequestOutcomeUnknownRecoveryKind,
  isSideEffectOutcomeUnknownRecoveryKind,
  MODEL_REQUEST_OUTCOME_UNKNOWN_RECOVERY_KIND,
  SIDE_EFFECT_OUTCOME_UNKNOWN_RECOVERY_KIND,
} from '../../lib/turnClient/turnEventDispatch.js'
import { TASK_STATUS } from '../../store/taskStatus.js'
import {
  buildChatFailureDisplayKey,
  buildChatFailureMessage,
  getVisibleModelErrorMessage,
  getVisibleTurnClarification,
  isPermanentFailedRetryRejectionFailure,
} from '../../lib/chatFlowGuards.js'
import { isUserStopped, terminalFailureEvidenceMeta, turnEventTimestamp } from './serverTurnFlow.js'
import { registerTurnRun, unregisterTurnRun } from './turnRunRegistry.js'
import { mergeAssistantText, missingAssistantTextSuffix } from '../../lib/assistantTextContinuity.js'
import { streamResumeOwnerScope } from '../../lib/streamResumeDismissals.js'
import {
  USER_PAUSED_TURN_CODE,
  acceptedUserPauseResponse,
  claimServerTurnResume,
  confirmedUserPauseSequence,
  failedRetryFailureFromError,
  isRecoverableServerMessage,
  matchesFailedTurnRetryResume,
  matchesManualRecoveryResume,
  mergeFailureDiagnostics,
  reduceResumedAssistantText,
  releaseServerTurnResume,
  resolveResumeRequestFlags,
  serverResumeAfterSequence,
  shouldKeepResumePending,
  terminalResumeText,
} from './serverTurnResumePolicy.js'

export {
  claimServerTurnResume,
  failedRetryFailureFromError,
  isRecoverableServerMessage,
  matchesFailedTurnRetryResume,
  matchesManualRecoveryResume,
  reduceResumedAssistantText,
  serverResumeAfterSequence,
  shouldKeepResumePending,
  terminalResumeText,
}

export default function useServerTurnResume({
  abortCtrlRef,
  clearToolApprovalForOwner,
  dispatch,
  dismissPendingApprovalForOwner,
  dismissResolvedApproval,
  requestServerToolApproval,
  resumingTurnIdsRef,
  stateActiveSessionId,
  stateResumeSignal,
  stateTurnRunActive,
  stateRef,
  t,
  manualRecoveryResume = null,
  onManualRecoveryConsumed,
  failedTurnRetry = null,
  onFailedTurnRetryConsumed,
  onFailedTurnRetrySettled,
  onUserPauseResumeRejected,
}) {
  useEffect(() => {
    const current = stateRef.current
    const session = current.sessions.find((item) => item.id === current.activeSessionId)
    const message = manualRecoveryResume?.kind === 'turn'
      ? [...(session?.messages || [])].reverse().find((item) => (
          item.role === 'assistant' && item.meta?.serverTurnId === manualRecoveryResume.turnId
          && item.meta?.serverRecoveryToolCallId === manualRecoveryResume.toolCallId
          && (!manualRecoveryResume.inlineGuard || item.id === manualRecoveryResume.inlineGuard.messageId)
        ))
      : failedTurnRetry?.sessionId === session?.id
        ? [...(session?.messages || [])].reverse().find((item) => (
            item.role === 'assistant' && item.meta?.serverTurnId === failedTurnRetry.turnId
          ))
      : [...(session?.messages || [])].reverse().find((item) => item.role === 'assistant')
    const turnId = message?.meta?.serverTurnId
    const manualRecovery = matchesManualRecoveryResume(session, message, manualRecoveryResume, {
      ownerScope: streamResumeOwnerScope(current),
    })
    if (manualRecoveryResume?.inlineGuard && !manualRecovery) {
      onManualRecoveryConsumed?.(manualRecoveryResume)
      return
    }
    if (abortCtrlRef.current) return
    // Removing a stale inline marker must not fall through to an automatic
    // reconnect while contradictory old streaming/blocked flags coexist.
    if (!manualRecovery && message?.meta?.serverRecoveryBlocked === true
      && isSideEffectOutcomeUnknownRecoveryKind(message.meta.serverRecoveryKind)) return
    const failedRetry = matchesFailedTurnRetryResume(session, message, failedTurnRetry)
    if ((failedTurnRetry?.code === USER_PAUSED_TURN_CODE || failedTurnRetry?.dismissalKey) && !failedRetry) {
      onFailedTurnRetryConsumed?.(failedTurnRetry)
      return
    }
    if (
      !session?.id
      || !turnId
      || (!manualRecovery && !failedRetry && !isRecoverableServerMessage(message))
      || !claimServerTurnResume(resumingTurnIdsRef.current, session.id, turnId)
    ) return

    const controller = new AbortController()
    const owner = { sessionId: session.id, turnId }
    const ownerScope = streamResumeOwnerScope(current)
    try {
      registerTurnRun({ sessionId: session.id, turnId, controller })
    } catch (error) {
      releaseServerTurnResume(resumingTurnIdsRef.current, session.id, turnId)
      if (error?.code !== 'SESSION_TURN_ALREADY_RUNNING') console.error('Failed to register resumed turn', error)
      return
    }
    abortCtrlRef.current = controller
    if (manualRecovery && onManualRecoveryConsumed?.(manualRecoveryResume) === false) {
      unregisterTurnRun({ sessionId: session.id, turnId, controller })
      releaseServerTurnResume(resumingTurnIdsRef.current, session.id, turnId)
      if (abortCtrlRef.current === controller) abortCtrlRef.current = null
      return
    }
    if (failedRetry) onFailedTurnRetryConsumed?.(failedTurnRetry)
    // Cleanup is per UI attempt. Another resume of the same durable turn
    // can start before this attempt's delayed row removal fires.
    const attemptId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const taskId = `resume-${turnId}-${attemptId}`
    const serverArtifacts = [...(message.meta?.serverArtifacts || [])]
    const failedRetryPartialText = failedRetry && typeof message.meta?.serverPartialText === 'string'
      ? message.meta.serverPartialText
      : ''
    const isUserPausedRetry = failedRetry && failedTurnRetry?.code === USER_PAUSED_TURN_CODE
    let afterSequence = serverResumeAfterSequence(message)
    const resumeResolution = failedRetry
      ? (isUserPausedRetry
          ? {
              type: 'user_paused_resume',
              ...(afterSequence >= 0 ? { paused_sequence: afterSequence } : {}),
              ...(failedTurnRetry.response ? { response: failedTurnRetry.response } : {}),
            }
          : null)
      : message.meta?.serverResumeResolution || null
    const messageTarget = { sessionId: session.id, messageId: message.id }
    const dispatchMessage = (type, payload) => dispatch({ type, payload, ...messageTarget })
    const storedStartedAt = message.meta?.turnStartedAt == null
      ? Number.NaN
      : Number(message.meta.turnStartedAt)
    const timestampStartedAt = message.timestamp == null ? Number.NaN : Number(message.timestamp)
    const turnStartedAt = Number.isFinite(storedStartedAt)
      ? storedStartedAt
      : Number.isFinite(timestampStartedAt) ? timestampStartedAt : Date.now()
    const turnActivityDispatcher = createBufferedTurnActivityDispatcher({ dispatch, taskId, messageTarget })
    controller.signal.addEventListener('abort', () => {
      turnActivityDispatcher.flush()
      if (typeof dismissPendingApprovalForOwner === 'function') dismissPendingApprovalForOwner(owner)
      else clearToolApprovalForOwner?.(owner)
    }, { once: true })
    const durablePartialText = !failedRetry && typeof message.meta?.serverPartialText === 'string'
      ? message.meta.serverPartialText
      : ''
    let currentAssistantText = mergeAssistantText(message.content, durablePartialText)
    let resumeAccepted = false
    let failedRetryResult = null
    const durablePartialSuffix = missingAssistantTextSuffix(message.content, durablePartialText)
    if (durablePartialSuffix) dispatchMessage('APPEND_TO_LAST_MESSAGE', durablePartialSuffix)
    dispatchMessage('UPDATE_LAST_MESSAGE_META', {
      turnStartedAt,
      turnCompletedAt: null,
      latency: null,
      streaming: true,
      serverConnectionState: 'reconnecting',
      serverRecoveryBlocked: false,
      serverRecoveryKind: null,
      serverRecoveryToolCallId: null,
      serverRecoveryModelRequestId: null,
      serverRecoveryActionPath: null,
      ...(failedRetry ? {
        failed: false,
        paused: false,
        serverClarification: null,
        serverFailure: null,
        serverFailureDisplayKey: null,
        serverPartialText: null,
      } : {}),
    })
    dispatch({
      type: 'ADD_TASK',
      payload: { id: taskId, name: t('chat.serverTurn.resumeTask'), detail: t('chat.serverTurn.resumeDetail'), status: TASK_STATUS.RUNNING, step: 1, stepLabel: t('chat.serverTurn.resuming'), perms: [] },
    })

    const resumeFlags = resolveResumeRequestFlags({
      manualRecovery,
      failedRetry,
      failedTurnRetry,
      message,
    })
    let resumeRequestIssued = false
    const runResume = () => runServerTurn({
      sessionId: session.id,
      turnId,
      resume: true,
      retryFailed: resumeFlags.retryFailed,
      retryRecovery: resumeFlags.retryRecovery,
      resumeResolution,
      afterSequence,
      signal: controller.signal,
      syncSessionSnapshot: true,
      onConnectionState: ({ status, attempt, maxAttempts }) => {
        if (status === 'reconnecting') {
          dispatchMessage('UPDATE_LAST_MESSAGE_META', { streaming: true, serverConnectionState: 'reconnecting', modelActivity: null })
          dispatch({ type: 'UPDATE_TASK', payload: { id: taskId, updates: { stepLabel: t('chat.serverTurn.reconnecting', { attempt, max: maxAttempts }) } } })
        } else if (status === 'connected') {
          dispatchMessage('UPDATE_LAST_MESSAGE_META', { streaming: true, serverConnectionState: 'connected', modelActivity: null })
          dispatch({ type: 'UPDATE_TASK', payload: { id: taskId, updates: { stepLabel: t('chat.serverTurn.reconnected') } } })
        } else if (status === 'cancelling') {
          dispatchMessage('UPDATE_LAST_MESSAGE_META', { streaming: true, serverConnectionState: 'cancelling', modelActivity: null })
          dispatch({ type: 'UPDATE_TASK', payload: { id: taskId, updates: { stepLabel: t('taskCenter.statuses.cancel_requested') } } })
        }
      },
      onActivity: turnActivityDispatcher.onActivity,
      onApprovalResolved: (approvalId) => dismissResolvedApproval?.(approvalId),
      onEvent: async (event, eventMeta) => {
        if (event?.type === 'turn.resumed') {
          if (!isUserPausedRetry) resumeAccepted = true
          else if (!resumeAccepted) {
            const receipt = acceptedUserPauseResponse(event, resumeResolution, {
              ...owner, messageId: message.id,
            })
            if (receipt) {
              resumeAccepted = true
              if (streamResumeOwnerScope(stateRef.current) === ownerScope) {
                if (receipt.steering) dispatch({ type: 'INSERT_STEERING_MESSAGE', payload: receipt.steering })
                // A draft callback cannot invalidate a committed server event.
                try { failedTurnRetry.onAccepted?.() } catch { /* presentation only */ }
              }
            }
          }
        }
        const previousAssistantText = currentAssistantText
        currentAssistantText = reduceResumedAssistantText(currentAssistantText, event)
        if (event.type === 'turn.interrupted'
          || event.type === 'turn.blocked'
          || event.type === 'turn.failed') {
          const suffix = currentAssistantText.startsWith(previousAssistantText)
            ? currentAssistantText.slice(previousAssistantText.length)
            : currentAssistantText
          if (suffix) dispatchMessage('APPEND_TO_LAST_MESSAGE', suffix)
        }
        const dispatchResult = await dispatchTurnEvent(event, {
          dispatch,
          taskId,
          messageTarget,
          flushToolOutput: turnActivityDispatcher.flush,
          approvalAlreadyResolved: eventMeta?.approvalAlreadyResolved === true,
          onApproval: (request) => requestServerToolApproval(request, owner),
          onArtifact: (artifact) => appendServerArtifact(artifact, serverArtifacts, dispatchMessage),
        })
        if (!dispatchResult?.cursorCommitted) {
          dispatchMessage('UPDATE_LAST_MESSAGE_META', { serverLastSequence: event.sequence })
        }
      },
    })
    const startResume = async () => {
      if (isUserPausedRetry && afterSequence < 0) {
        // A legacy transcript has no trustworthy cursor. Confirm the current
        // server pause before writing a resolution and replay from that cursor.
        const turn = await getServerTurn({ ...owner, signal: controller.signal })
        const confirmedSequence = confirmedUserPauseSequence(turn, owner)
        const latest = stateRef.current
        const row = latest.sessions.find(item => item.id === session.id)?.messages?.find(item => item.id === message.id)
        if (confirmedSequence === null || streamResumeOwnerScope(latest) !== ownerScope
          || latest.activeSessionId !== session.id || row?.meta?.serverTurnId !== turnId
          || row.meta.cancelled === true || serverResumeAfterSequence(row) >= 0) {
          throw Object.assign(new Error('TURN_RESOLUTION_STALE'), { code: 'TURN_RESOLUTION_STALE' })
        }
        resumeResolution.paused_sequence = confirmedSequence
        afterSequence = confirmedSequence
      }
      resumeRequestIssued = true
      return runResume()
    }
    startResume().then(({ terminal, sessionSnapshot }) => {
      if (failedRetry) failedRetryResult = { terminal }
      turnActivityDispatcher.flush()
      if (terminal.type === 'turn.failed') {
        const error = createTurnFailureError(terminal.payload)
        error.turnCompletedAt = turnEventTimestamp(terminal)
        error.sessionSnapshot = sessionSnapshot
        throw error
      }
      if (terminal.type === 'turn.cancelled') {
        const error = new Error('Generation stopped')
        error.name = 'AbortError'
        error.turnCompletedAt = turnEventTimestamp(terminal)
        throw error
      }
      if (terminal.type === 'turn.blocked') {
        const blockedFailure = createTurnFailureError(terminal.payload, {
          fallbackCode: String(terminal.payload?.code || 'TURN_RECOVERY_BLOCKED'),
        }).serverFailure
        dispatchMessage('UPDATE_LAST_MESSAGE_META', {
          turnStartedAt,
          turnCompletedAt: null,
          latency: null,
          streaming: false,
          cancelled: false,
          interrupted: false,
          paused: false,
          failed: false,
          serverArtifacts,
          serverFailure: blockedFailure,
          serverConnectionState: 'blocked',
          serverRecoveryBlocked: true,
          serverRecoveryKind: null,
          serverRecoveryToolCallId: null,
          serverRecoveryModelRequestId: null,
          serverRecoveryActionPath: null,
          ...(isSideEffectOutcomeUnknownRecoveryKind(terminal.payload?.recoveryKind) ? {
            serverRecoveryKind: SIDE_EFFECT_OUTCOME_UNKNOWN_RECOVERY_KIND,
            serverRecoveryToolCallId: terminal.payload?.toolCallId || null,
            serverRecoveryActionPath: '/settings?tab=recovery',
          } : {}),
          ...(isModelRequestOutcomeUnknownRecoveryKind(terminal.payload?.recoveryKind) ? {
            serverRecoveryKind: MODEL_REQUEST_OUTCOME_UNKNOWN_RECOVERY_KIND,
            serverRecoveryModelRequestId: terminal.payload?.modelRequestId || null,
            serverRecoveryActionPath: '/settings?tab=recovery',
          } : {}),
          serverClarification: null,
          directoryAuthorizationPending: false,
          serverResumeResolution: null,
        })
        dispatch({
          type: 'UPDATE_TASK',
          payload: {
            id: taskId,
            updates: {
              status: TASK_STATUS.PENDING,
              stepLabel: terminal.payload?.recoveryKind === MODEL_REQUEST_OUTCOME_UNKNOWN_RECOVERY_KIND
                ? t('chatMessages.modelRequestUnknownTitle')
                : terminal.payload?.recoveryKind === SIDE_EFFECT_OUTCOME_UNKNOWN_RECOVERY_KIND
                  ? t('chatMessages.sideEffectUnknownTitle')
                  : t('chat.serverTurn.resumeFailed'),
            },
          },
        })
        return
      }
      const terminalText = terminalResumeText(currentAssistantText, terminal, t)
      if (terminalText) dispatchMessage('APPEND_TO_LAST_MESSAGE', terminalText)
      const completedAt = turnEventTimestamp(terminal)
      const timingMeta = {
        turnStartedAt,
        turnCompletedAt: completedAt,
        latency: Math.max(0, completedAt - turnStartedAt),
      }
      if (terminal.type === 'turn.paused') {
        dispatchMessage('UPDATE_LAST_MESSAGE_META', {
          ...timingMeta,
          streaming: false,
          cancelled: false,
          failed: false,
          interrupted: false,
          paused: true,
          serverArtifacts,
          serverConnectionState: 'paused',
          serverClarification: terminal.payload?.clarification || null,
          directoryAuthorizationPending: false,
          serverResumeResolution: null,
        })
        dispatch({
          type: 'UPDATE_TASK',
          payload: {
            id: taskId,
            updates: {
              status: TASK_STATUS.PENDING,
              stepLabel: getVisibleTurnClarification(terminal.payload?.clarification, t),
            },
          },
        })
        return
      }
      dispatchMessage('UPDATE_LAST_MESSAGE_META', {
        ...timingMeta,
        streaming: false,
        cancelled: false,
        failed: false,
        interrupted: false,
        paused: false,
        serverClarification: null,
        directoryAuthorizationPending: false,
        directoryAuthorizationError: null,
        serverResumeResolution: null,
        serverArtifacts,
        serverConnectionState: null,
      })
      if (sessionSnapshot) {
        dispatch({
          type: 'APPLY_SERVER_SESSION_SNAPSHOT',
          payload: { sessionId: session.id, snapshot: sessionSnapshot },
        })
      }
      dispatch({ type: 'UPDATE_TASK', payload: { id: taskId, updates: { status: TASK_STATUS.COMPLETED, stepLabel: t('chat.serverTurn.resumed') } } })
    }).catch((error) => {
      if (failedRetry) failedRetryResult = { failed: true, error }
      turnActivityDispatcher.flush()
      const stopped = isUserStopped(error) && (!isUserPausedRetry || resumeRequestIssued)
      const recoveryDeadLetter = error?.recovery?.status === 'dead_letter'
      const permanentFailedRetryRejection = failedRetry
        && isPermanentFailedRetryRejectionFailure(error)
      const recoveryFailure = recoveryDeadLetter
        ? {
            code: String(error?.code || 'TURN_RECOVERY_DEAD_LETTER'),
            retryable: false,
            manualRetryable: true,
            incompleteReason: 'recovery_attempts_exhausted',
            missingRequirements: ['execution_environment_repair', 'explicit_recovery_retry'],
          }
        : null
      const currentFailure = error?.serverFailure || recoveryFailure || createTurnFailureError(
        error,
        { fallbackCode: String(error?.code || 'TURN_REQUEST_FAILED') },
      ).serverFailure
      const durableFailure = permanentFailedRetryRejection
        ? failedRetryFailureFromError(error, message.meta?.serverFailure)
        : mergeFailureDiagnostics(
            currentFailure,
            message.meta?.serverFailure,
          )
      const failureEvidenceMeta = terminalFailureEvidenceMeta(error)
      if (!Object.hasOwn(failureEvidenceMeta, 'serverPartialText') && failedRetryPartialText) {
        failureEvidenceMeta.serverPartialText = failedRetryPartialText
      }
      const completedAt = turnEventTimestamp(error?.turnCompletedAt)
      const timingMeta = {
        turnStartedAt,
        turnCompletedAt: completedAt,
        latency: Math.max(0, completedAt - turnStartedAt),
      }
      if (shouldKeepResumePending({ resumeResolution, resumeAccepted, stopped })) {
        const resumeError = getVisibleModelErrorMessage(error, t)
        if (isUserPausedRetry) {
          const latest = stateRef.current.sessions.find(item => item.id === session.id)?.messages
            ?.find(item => item.id === message.id)
          const stale = streamResumeOwnerScope(stateRef.current) !== ownerScope
            || latest?.meta?.serverTurnId !== turnId || latest.meta.cancelled === true
            || serverResumeAfterSequence(latest) > serverResumeAfterSequence(message)
          if (stale) return
        }
        dispatchMessage('UPDATE_LAST_MESSAGE_META', {
          ...timingMeta,
          streaming: false,
          cancelled: false,
          failed: false,
          interrupted: false,
          paused: true,
          serverConnectionState: 'paused',
          directoryAuthorizationPending: false,
          directoryAuthorizationError: resumeError,
          ...(isUserPausedRetry ? {
            serverClarification: message.meta.serverClarification,
            serverPartialText: message.meta.serverPartialText,
            ...(afterSequence >= 0 ? { serverLastSequence: afterSequence } : {}),
          } : {}),
          serverResumeResolution: null,
          serverArtifacts,
        })
        dispatch({ type: 'UPDATE_TASK', payload: { id: taskId, updates: { status: TASK_STATUS.PENDING, stepLabel: t('chat.serverTurn.resumeFailed') } } })
        if (isUserPausedRetry && !isUserStopped(error)) onUserPauseResumeRejected?.({ sessionId: session.id, message: resumeError })
        return
      }
      if (!stopped) {
        const partialSuffix = missingAssistantTextSuffix(currentAssistantText, error.partialText || '')
        if (partialSuffix) {
          dispatchMessage('APPEND_TO_LAST_MESSAGE', partialSuffix)
          currentAssistantText = mergeAssistantText(currentAssistantText, error.partialText || '')
        }
        const serverFailureDisplayKey = buildChatFailureDisplayKey(turnId, error)
        dispatch({
          type: 'APPEND_TO_LAST_MESSAGE',
          payload: buildChatFailureMessage(error, t),
          meta: { serverFailureDisplayKey },
          ...messageTarget,
        })
        dispatchMessage('UPDATE_LAST_MESSAGE_META', {
          ...timingMeta,
          streaming: false,
          markPendingApprovalsUnverified: true,
          cancelled: false,
          paused: false,
          failed: true,
          interrupted: false,
          serverClarification: null,
          directoryAuthorizationPending: false,
          directoryAuthorizationError: null,
          serverResumeResolution: null,
          serverArtifacts,
          serverConnectionState: recoveryDeadLetter ? 'blocked' : null,
          serverRecoveryBlocked: recoveryDeadLetter,
          serverFailure: durableFailure,
          serverFailureDisplayKey,
          ...failureEvidenceMeta,
        })
      } else {
        dispatchMessage('UPDATE_LAST_MESSAGE_META', {
          ...timingMeta,
          streaming: false,
          markPendingApprovalsUnverified: true,
          cancelled: true,
          failed: false,
          interrupted: false,
          paused: false,
          serverClarification: null,
          directoryAuthorizationPending: false,
          directoryAuthorizationError: null,
          serverResumeResolution: null,
          serverArtifacts,
          serverConnectionState: 'cancelled',
        })
      }
      dispatch({ type: 'UPDATE_TASK', payload: { id: taskId, updates: { status: stopped ? TASK_STATUS.CANCELLED : TASK_STATUS.FAILED, stepLabel: stopped ? t('chat.serverTurn.cancelled') : t('chat.serverTurn.resumeFailed') } } })
      if (!stopped && error.sessionSnapshot) {
        dispatch({
          type: 'APPLY_SERVER_SESSION_SNAPSHOT',
          payload: { sessionId: session.id, snapshot: error.sessionSnapshot },
        })
      }
    }).finally(() => {
      turnActivityDispatcher.dispose()
      releaseServerTurnResume(resumingTurnIdsRef.current, session.id, turnId)
      if (failedRetry) {
        onFailedTurnRetrySettled?.({
          sessionId: session.id,
          turnId,
          result: failedRetryResult,
        })
      }
      clearToolApprovalForOwner(owner)
      unregisterTurnRun({ sessionId: session.id, turnId, controller })
      if (abortCtrlRef.current === controller) abortCtrlRef.current = null
      setTimeout(() => dispatch({ type: 'REMOVE_TASK', payload: taskId }), 5000)
    })
  }, [abortCtrlRef, clearToolApprovalForOwner, dismissPendingApprovalForOwner, dismissResolvedApproval, dispatch, failedTurnRetry, manualRecoveryResume, onFailedTurnRetryConsumed, onFailedTurnRetrySettled, onManualRecoveryConsumed, onUserPauseResumeRejected, requestServerToolApproval, resumingTurnIdsRef, stateActiveSessionId, stateRef, stateResumeSignal, stateTurnRunActive, t])
}
