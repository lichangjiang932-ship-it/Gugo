import { approvalOutcomeFromToolResult } from '../approvalToolState.js'

/**
 * The approval request as the card reads it.
 *
 * The card is about one tool call, so the request keeps the tool name, its
 * arguments and the risk the policy decided on.
 */
export function approvalRequest(payload = {}) {
  return {
    id: payload.approvalId,
    name: payload.toolName,
    args: payload.args || {},
    risk: payload.risk,
    metadataSource: payload.metadataSource === 'declared' ? 'declared' : 'fallback',
    reason: payload.reason,
  }
}

/**
 * The approval state an event carries.
 *
 * The approval events carry no call id, so they never name a tool step: the
 * request is recorded on the turn, and a step of that tool only says that its
 * execution cannot be confirmed while the decision is outstanding. The tool
 * result does carry the call id, so a refusal lands on its own step.
 *
 * The request events land in the same fenced state update as the event that
 * caused them, so an event from another turn or an older sequence cannot
 * change what this message is waiting for.
 */
function approvalActionsFor(event, payload, failed, cursor) {
  if (event?.type === 'approval.required') {
    return [{
      type: 'UPDATE_TOOL_CALL_APPROVAL',
      payload: { approvalId: payload.approvalId, toolName: payload.toolName, pending: 'open' },
      ...cursor,
    }]
  }
  if (event?.type === 'approval.resolved') {
    // The decision is not the result: approving says nothing about whether the
    // tool ran or succeeded, so no step is marked as done here.
    return [{
      type: 'UPDATE_TOOL_CALL_APPROVAL',
      payload: { approvalId: payload.approvalId, pending: 'closed' },
      ...cursor,
    }]
  }
  if (event?.type === 'tool.completed' && failed) {
    const state = approvalOutcomeFromToolResult(payload.result)
    if (!state) return []
    // The outcome belongs to the call the result carries, so it needs no
    // cursor of its own — and it settles no request: without a request id it
    // cannot prove which request it belongs to.
    return [{
      type: 'UPDATE_TOOL_CALL_APPROVAL',
      payload: { toolCallId: payload.toolCallId, state },
    }]
  }
  return []
}

/** Send the approval state of an event to the message that shows the step. */
export function dispatchApprovalEvents(dispatchMessage, { event, payload, failed = false, cursor = null } = {}) {
  for (const action of approvalActionsFor(event, payload, failed, cursor)) dispatchMessage(action)
}
