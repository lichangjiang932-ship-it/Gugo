import { describeAttachmentPrompt } from '../../lib/attachments.js'
import { buildDriftTurnReplayRequest, buildModelFailureRetryRequest } from './modelFailureRetry.js'

export function useChatReplayActions({
  dispatch,
  handleDismissResume,
  handleResume,
  isGenerating,
  lang,
  modelReadiness,
  setShowModelPicker,
  showModelUnavailable,
  stateRef,
  triggerSendFlow,
}) {
  const sendReplayRequest = (request) => {
    if (!request) return false
    if (!modelReadiness.canSend) {
      showModelUnavailable(modelReadiness)
      return false
    }
    setShowModelPicker(false)
    triggerSendFlow(
      request.content || describeAttachmentPrompt(request.attachments, lang),
      request.attachments,
      request.historyLimit,
    )
    return true
  }

  const handleRetryModelFailure = (failedMessage) => {
    if (isGenerating) return false
    const current = stateRef.current
    const session = current.sessions.find((item) => item.id === current.activeSessionId)
    return sendReplayRequest(buildModelFailureRetryRequest(session?.messages, failedMessage))
  }

  const handleReplayDriftTurn = (anchorMessage = null) => {
    if (isGenerating) return false
    const current = stateRef.current
    const session = current.sessions.find((item) => item.id === current.activeSessionId)
    return sendReplayRequest(buildDriftTurnReplayRequest(session?.messages, anchorMessage))
  }

  const handleResumeOrReplay = () => {
    if (handleReplayDriftTurn()) {
      handleDismissResume?.()
      return
    }
    handleResume?.()
  }

  const handleAnswerClarification = ({ message, sessionId: targetSessionId, response }) => {
    const answer = String(response || '').trim()
    if (!answer) return
    const turnId = String(message?.meta?.serverTurnId || '').trim()
    const pausedSequence = message?.meta?.serverLastSequence
    if (targetSessionId && message?.id && turnId && Number.isSafeInteger(pausedSequence) && pausedSequence >= 0) {
      dispatch?.({
        type: 'UPDATE_LAST_MESSAGE_META',
        sessionId: targetSessionId,
        messageId: message.id,
        payload: {
          streaming: true,
          paused: false,
          failed: false,
          serverConnectionState: 'reconnecting',
          serverResumeResolution: {
            type: 'clarification_response',
            response: answer,
            paused_sequence: pausedSequence,
          },
        },
      })
      return
    }
    triggerSendFlow(answer)
  }

  return { handleRetryModelFailure, handleReplayDriftTurn, handleResumeOrReplay, handleAnswerClarification }
}
