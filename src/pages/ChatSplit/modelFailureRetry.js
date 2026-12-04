import { isModelPreExecutionFailure } from '../../lib/chatFlowGuards.js'
import { isSideEffectOutcomeUnknownRecoveryKind } from '../../lib/turnClient/turnFailurePayload.js'
import { buildMessageReplayRequest } from './messageReplay.js'

const UNRESUMABLE_DRIFT_CODES = new Set([
  'TURN_TOOL_IMPLEMENTATION_DRIFT',
  'TURN_TOOL_CATALOG_DRIFT',
  'TURN_POLICY_CONTEXT_DRIFT',
  'TURN_MODEL_BINDING_DRIFT',
  'TURN_PERMISSION_CONTEXT_DRIFT',
  'TURN_RUNTIME_PLUGIN_RELEASE_DRIFT',
  'TURN_RUNTIME_PLUGIN_RELEASE_UNPINNED',
  'TURN_EXECUTION_ENVIRONMENT_MISSING',
  'TOOL_IMPLEMENTATION_REVISION_UNAVAILABLE',
  'MODEL_REQUEST_CONTEXT_DRIFT',
  'TURN_FAILED_RETRY_CHECKPOINT_REQUIRED',
  'TURN_FAILED_RETRY_CHECKPOINT_CONFLICT',
])

export function buildModelFailureRetryRequest(messages, failedMessage) {
  if (!isModelPreExecutionFailure(failedMessage)) return null
  const request = buildMessageReplayRequest(messages, failedMessage)
  if (!request) return null
  return {
    content: request.content,
    attachments: request.attachments,
    historyLimit: request.historyLimit,
  }
}

export function isEnvironmentDriftTurnFailure(message) {
  if (!message || message.role !== 'assistant') return false
  if (isSideEffectOutcomeUnknownRecoveryKind(message?.meta?.serverRecoveryKind)) return false
  const code = String(message?.meta?.serverFailure?.code || '').trim().toUpperCase()
  return UNRESUMABLE_DRIFT_CODES.has(code)
}

export function buildDriftTurnReplayRequest(messages, anchorMessage = null) {
  const list = Array.isArray(messages) ? messages : []
  const target = anchorMessage || [...list].reverse().find((item) => item?.role === 'assistant')
  if (!isEnvironmentDriftTurnFailure(target)) return null
  const request = buildMessageReplayRequest(list, target)
  if (!request) return null
  return {
    content: request.content,
    attachments: request.attachments,
    historyLimit: request.historyLimit,
  }
}
