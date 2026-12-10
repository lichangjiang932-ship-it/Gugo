import { TOOL_CALL_STATUS } from '../store/taskStatus.js'

/**
 * What the approval layer can say about one tool step.
 *
 * The refusal states are facts about one specific step: they come from the
 * tool result, which carries the call id. "Approval pending" is not — the
 * approval events carry no call id, so no step may claim to be the one
 * waiting. A step only says that its own execution cannot be confirmed while
 * a decision about its tool is outstanding.
 */
export const APPROVAL_TOOL_STATE = Object.freeze({
  UNCONFIRMED: 'approval_unconfirmed',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
  NOT_APPROVED: 'not_approved',
})

const TERMINAL_TOOL_STATUSES = new Set([
  TOOL_CALL_STATUS.SUCCESS,
  TOOL_CALL_STATUS.ERROR,
  TOOL_CALL_STATUS.CANCELLED,
])

const APPROVAL_STATUS_KEYS = {
  [APPROVAL_TOOL_STATE.UNCONFIRMED]: 'chatMessages.toolApprovalUnconfirmed',
  [APPROVAL_TOOL_STATE.REJECTED]: 'chatMessages.toolApprovalRejected',
  [APPROVAL_TOOL_STATE.EXPIRED]: 'chatMessages.toolApprovalExpired',
  [APPROVAL_TOOL_STATE.CANCELLED]: 'chatMessages.toolApprovalCancelled',
  [APPROVAL_TOOL_STATE.NOT_APPROVED]: 'chatMessages.toolApprovalNotApproved',
}

const APPROVAL_REASON_KEYS = {
  [APPROVAL_TOOL_STATE.REJECTED]: 'toolApproval.reasonDenied',
  [APPROVAL_TOOL_STATE.EXPIRED]: 'toolApproval.reasonExpired',
  [APPROVAL_TOOL_STATE.CANCELLED]: 'toolApproval.reasonCancelled',
  [APPROVAL_TOOL_STATE.NOT_APPROVED]: 'toolApproval.reasonRequired',
}

/** A call that already reported a result is no longer waiting for a decision. */
export function isTerminalToolCall(call) {
  return TERMINAL_TOOL_STATUSES.has(String(call?.status || ''))
}

/** The approval outcome a finished tool result carries, if it carries one. */
export function approvalOutcomeFromToolResult(result) {
  const code = String(result?.code || '')
  if (code === 'approval_denied') return APPROVAL_TOOL_STATE.REJECTED
  if (code === 'approval_expired') return APPROVAL_TOOL_STATE.EXPIRED
  if (code === 'turn_cancelled' || code === 'cancelled') return APPROVAL_TOOL_STATE.CANCELLED
  if (code === 'approval_required') return APPROVAL_TOOL_STATE.NOT_APPROVED
  return null
}

/**
 * The approval state a step shows, wherever it came from.
 *
 * The live turn learns the outcome from the tool result and remembers it on
 * the step. A session restored from the server has no such memory, but it
 * does have the tool result's own error code — the same code the live path
 * used. Reading the state from that code keeps a restored session and a live
 * one saying the same thing about the same call.
 */
export function effectiveApprovalState(call) {
  const stored = String(call?.approvalState || '')
  if (stored) return stored
  return approvalOutcomeFromToolResult({ code: call?.errorCode }) || ''
}

/**
 * The status key a tool step shows for its approval state.
 *
 * "Unconfirmed" only applies while the call is still open: once the tool
 * reported a result, that result is the truth. A refusal is a decision about
 * the call itself, so it stays visible next to the outcome.
 */
export function approvalToolStatusKey(call) {
  const state = effectiveApprovalState(call)
  const key = APPROVAL_STATUS_KEYS[state]
  if (!key) return ''
  if (state === APPROVAL_TOOL_STATE.UNCONFIRMED) {
    return isTerminalToolCall(call) ? '' : key
  }
  return key
}

/**
 * The reader-facing sentence for a call that never ran because of the
 * approval. The tool result's own message is written for the model ("do not
 * retry as-is"), so it is not what the reader is shown here.
 */
export function approvalToolReasonKey(call) {
  return APPROVAL_REASON_KEYS[effectiveApprovalState(call)] || ''
}
