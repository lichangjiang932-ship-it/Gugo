import { TOOL_LIVE_OUTPUT_CHAR_LIMIT } from '../../lib/turnClient/toolOutputBuffer.js'
import { removeVerifiedLocalFilesFromRetained } from '../../lib/localFileReferences.js'
import { APPROVAL_TOOL_STATE } from '../../lib/approvalToolState.js'
import { TOOL_CALL_STATUS } from '../taskStatus.js'
import { preserveModelActivityTiming } from '../modelActivityTiming.js'

/**
 * The approval requests a turn is still waiting for, keyed by request id.
 *
 * One request per id: a decision settles the request it names and nothing
 * else. A tool result that carries no request id cannot prove which request
 * it settled, so it settles none.
 */
function pendingApprovalSet(current, { action, approvalId, toolName }) {
  if (action === 'clear') return {}
  const set = current && typeof current === 'object' ? { ...current } : {}
  if (action === 'open') {
    return approvalId ? { ...set, [approvalId]: { toolName: String(toolName || '') } } : set
  }
  if (action === 'closed' && approvalId) delete set[approvalId]
  return set
}

function withoutUnconfirmed(call) {
  const rest = { ...call }
  delete rest.approvalState
  return rest
}

/**
 * The message after its turn ended: no request is open any more.
 *
 * Only the display of the request goes away. No step is marked as refused or
 * done — the turn ending says nothing about how the tool would have run.
 */
function withoutPendingApprovals(meta) {
  const rest = { ...meta }
  delete rest.pendingApprovals
  if (Array.isArray(meta.toolCalls)) rest.toolCalls = stripLegacyUnconfirmedTools(meta.toolCalls)
  return rest
}

function stripLegacyUnconfirmedTools(calls) {
  const hasLegacyState = (call) => call?.approvalState === APPROVAL_TOOL_STATE.UNCONFIRMED
  return calls.some(hasLegacyState) ? calls.map((call) => hasLegacyState(call) ? withoutUnconfirmed(call) : call) : calls
}

// Losing the subscription isn't a decision. Retain the identity so replay can
// confirm or settle only the matching request; don't keep claiming it is open.
function markApprovalsUnverified(meta) {
  const pending = Object.entries(meta.pendingApprovals || {})
  if (pending.every(([, entry]) => entry?.unverified === true)) return meta
  return { ...meta, pendingApprovals: Object.fromEntries(pending.map(([id, entry]) => [id, { ...entry, unverified: true }])) }
}

function appendClientReasoningTrace(prevTrace, { delta, iteration, toolCountBefore }) {
  const iter = Number.isInteger(iteration) && iteration >= 0 ? iteration : 0
  const count = Number.isInteger(toolCountBefore) && toolCountBefore >= 0 ? toolCountBefore : 0
  const list = Array.isArray(prevTrace) ? prevTrace : []
  const last = list.at(-1)
  if (last && last.iteration === iter && last.toolCountBefore === count) {
    return [...list.slice(0, -1), { ...last, text: `${last.text || ''}${delta}` }]
  }
  return [...list, { iteration: iter, text: delta, toolCountBefore: count }]
}

function applyStreamCursor(message, action) {
  const meta = message.meta || {}
  if (action.transientTurnActivity) {
    if (action.serverTurnId && meta.serverTurnId && action.serverTurnId !== meta.serverTurnId) {
      return { ignored: true, meta }
    }
    if (meta.streaming === false) return { ignored: true, meta }
  }
  if (!Number.isInteger(action.serverSequence)) return { ignored: false, meta }
  if (action.serverTurnId && meta.serverTurnId && action.serverTurnId !== meta.serverTurnId) {
    return { ignored: true, meta }
  }
  if (Number.isInteger(meta.serverLastSequence) && action.serverSequence <= meta.serverLastSequence) {
    return { ignored: true, meta }
  }
  return {
    ignored: false,
    meta: {
      ...meta,
      ...(action.serverTurnId ? { serverTurnId: action.serverTurnId } : {}),
      serverLastSequence: action.serverSequence,
    },
  }
}

function clearRecoveredRetryFallback(currentMeta, patch = {}, { forceOnProgress = false } = {}) {
  if (Object.hasOwn(patch, 'modelFallback')) return patch
  if (currentMeta?.modelFallback?.kind !== 'retry') return patch
  if (forceOnProgress) return { ...patch, modelFallback: null }
  if (!Object.hasOwn(patch, 'modelActivity')) return patch
  const activity = patch.modelActivity
  const recovered = activity === null
    || ['streaming', 'tool_arguments', 'tool_call_ready'].includes(activity?.phase)
    || ['reasoning', 'responding', 'tool_arguments', 'tool_call_ready'].includes(activity?.kind)
  return recovered ? { ...patch, modelFallback: null } : patch
}

function finalizeRunningToolCalls(meta, finalizer) {
  if (!finalizer) return meta
  const status = finalizer.status === TOOL_CALL_STATUS.ERROR
    ? TOOL_CALL_STATUS.ERROR
    : TOOL_CALL_STATUS.CANCELLED
  const calls = Array.isArray(meta.toolCalls) ? meta.toolCalls : []
  let changed = false
  const toolCalls = calls.map((call) => {
    if (call?.status !== TOOL_CALL_STATUS.RUNNING) return call
    changed = true
    return {
      ...call,
      status,
      ...(status === TOOL_CALL_STATUS.ERROR
        ? {
            error: finalizer.error || call.error || 'Turn ended before the tool returned a result',
            errorCode: finalizer.errorCode || call.errorCode || 'TURN_TERMINATED',
          }
        : {}),
    }
  })
  return changed ? { ...meta, toolCalls } : meta
}

export function reduceMessageState(state, action) {
  switch (action.type) {
    case 'SEND_MESSAGE': {
      const payload = action.payload
      const content = typeof payload === 'string' ? payload : payload?.content ?? ''
      const msgAttachments = typeof payload === 'string' ? [] : payload?.attachments || []
      const safeAttachments = msgAttachments.filter((item) => item?.id).map((item) => ({
        id: String(item.id),
        name: String(item.name || 'attachment').split(/[\\/]/).pop(),
        mimeType: String(item.mimeType || 'application/octet-stream'),
        size: Math.max(0, Number(item.size) || 0),
        sha256: String(item.sha256 || ''),
        downloadUrl: String(item.downloadUrl || ''),
      }))
      const targetSessionId = payload?.sessionId || state.activeSessionId
      if (!targetSessionId) return state

      const userMsg = {
        id: payload?.id || crypto.randomUUID?.() || `${Date.now()}-u`,
        role: 'user',
        content,
        attachments: safeAttachments,
        meta: { pendingServerSync: true },
        timestamp: Date.now(),
      }

      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === targetSessionId
            ? { ...s, messages: [...s.messages, userMsg], updatedAt: Date.now() }
            : s
        ),
      }
    }

    case 'INSERT_STEERING_MESSAGE': {
      const payload = action.payload || {}
      const targetSessionId = payload.sessionId || state.activeSessionId
      const content = String(payload.content || '').trim()
      const id = String(payload.id || '').trim()
      const clientRequestId = String(payload.clientRequestId || '').trim()
      if (!targetSessionId || !content || !id || !clientRequestId) return state

      return {
        ...state,
        sessions: state.sessions.map((session) => {
          if (session.id !== targetSessionId) return session
          const duplicate = session.messages.some((message) => (
            message.id === id
              || (payload.turnId && message?.meta?.serverTurnId === payload.turnId
                && message.meta.steeringClientRequestId === clientRequestId)
          ))
          if (duplicate) return session
          let assistantIndex = payload.beforeMessageId
            ? session.messages.findIndex((message) => message.id === payload.beforeMessageId)
            : -1
          if (assistantIndex < 0) {
            assistantIndex = session.messages.findLastIndex((message) => (
              message?.role === 'assistant'
                && message?.meta?.serverTurnId === payload.turnId
            ))
          }
          if (assistantIndex < 0) return session
          const messages = [...session.messages]
          messages.splice(assistantIndex, 0, {
            id,
            role: 'user',
            content,
            meta: {
              pendingServerSync: true,
              steering: true,
              steeringClientRequestId: clientRequestId,
              serverTurnId: payload.turnId || null,
            },
            timestamp: Number(payload.createdAt) || Date.now(),
          })
          return { ...session, messages, updatedAt: Date.now() }
        }),
      }
    }

    case 'RECEIVE_MESSAGE': {
      const content =
        typeof action.payload === 'string'
          ? action.payload
          : action.payload?.content ?? ''
      const meta = typeof action.payload === 'object' ? action.payload?.meta ?? null : null
      const targetSessionId = action.payload?.sessionId || state.activeSessionId
      if (!targetSessionId) return state

      const assistantMsg = {
        id: action.payload?.id || crypto.randomUUID?.() || `${Date.now() + 1}-a`,
        role: 'assistant',
        content,
        meta,
        timestamp: Date.now() + 1,
      }

      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === targetSessionId
            ? { ...s, messages: [...s.messages, assistantMsg], updatedAt: Date.now() }
            : s
        ),
      }
    }

    case 'RESET_LAST_MESSAGE_STREAM': {
      const targetSessionId = action.sessionId || state.activeSessionId
      if (!targetSessionId) return state
      return {
        ...state,
        sessions: state.sessions.map((session) => {
          if (session.id !== targetSessionId || session.messages.length === 0) return session
          const messages = [...session.messages]
          const messageIndex = action.messageId
            ? messages.findIndex((message) => message.id === action.messageId)
            : messages.length - 1
          if (messageIndex < 0 || messages[messageIndex].role !== 'assistant') return session
          const message = messages[messageIndex]
          const cursor = applyStreamCursor(message, action)
          if (cursor.ignored) return session
          messages[messageIndex] = {
            ...message,
            content: String(action.payload?.content || ''),
            meta: {
              ...cursor.meta,
              ...(action.meta || {}),
              reasoning: String(action.payload?.reasoning || ''),
              reasoningTrace: String(action.payload?.reasoning || '').trim()
                ? [{ iteration: 0, text: String(action.payload?.reasoning || ''), toolCountBefore: 0 }]
                : [],
            },
          }
          return { ...session, messages, updatedAt: Date.now() }
        }),
      }
    }

    case 'APPEND_REASONING_TO_LAST_MESSAGE': {
      const targetSessionId = action.sessionId || state.activeSessionId
      if (!targetSessionId) return state
      const delta = action.payload ?? ''
      if (!delta && !Number.isInteger(action.serverSequence)) return state
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== targetSessionId || s.messages.length === 0) return s
          const msgs = [...s.messages]
          const messageIndex = action.messageId ? msgs.findIndex((message) => message.id === action.messageId) : msgs.length - 1
          if (messageIndex < 0) return s
          const last = msgs[messageIndex]
          if (last.role !== 'assistant') return s
          const cursor = applyStreamCursor(last, action)
          if (cursor.ignored) return s
          const prevTrace = Array.isArray(cursor.meta.reasoningTrace) ? cursor.meta.reasoningTrace : []
          const nextTrace = delta ? appendClientReasoningTrace(prevTrace, {
            delta,
            iteration: action.meta?.modelActivity?.iteration,
            toolCountBefore: Array.isArray(cursor.meta.toolCalls) ? cursor.meta.toolCalls.length : 0,
          }) : prevTrace
          msgs[messageIndex] = {
            ...last,
            meta: {
              ...cursor.meta,
              ...clearRecoveredRetryFallback(cursor.meta, preserveModelActivityTiming(cursor.meta, action.meta || {}), { forceOnProgress: true }),
              reasoning: (cursor.meta.reasoning || '') + delta,
              reasoningTrace: nextTrace,
            },
          }
          return { ...s, messages: msgs, updatedAt: Date.now() }
        }),
      }
    }

    case 'APPEND_TO_LAST_MESSAGE': {
      const targetSessionId = action.sessionId || state.activeSessionId
      if (!targetSessionId) return state
      const delta = action.payload ?? ''
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== targetSessionId || s.messages.length === 0) return s
          const msgs = [...s.messages]
          const messageIndex = action.messageId ? msgs.findIndex((message) => message.id === action.messageId) : msgs.length - 1
          if (messageIndex < 0) return s
          const last = msgs[messageIndex]
          if (last.role !== 'assistant') return s
          const failureDisplayKey = String(action.meta?.serverFailureDisplayKey || '').trim()
          if (failureDisplayKey && last.meta?.serverFailureDisplayKey === failureDisplayKey) return s
          const cursor = applyStreamCursor(last, action)
          if (cursor.ignored) return s
          msgs[messageIndex] = {
            ...last,
            content: (last.content || '') + delta,
            meta: {
              ...cursor.meta,
              ...clearRecoveredRetryFallback(cursor.meta, preserveModelActivityTiming(cursor.meta, action.meta || {}), { forceOnProgress: true }),
            },
          }
          return { ...s, messages: msgs, updatedAt: Date.now() }
        }),
      }
    }

    case 'UPDATE_LAST_MESSAGE_META': {
      const targetSessionId = action.sessionId || state.activeSessionId
      if (!targetSessionId) return state
      const {
        finalizeRunningToolCalls: finalizer = null,
        clearPendingApprovals = false,
        markPendingApprovalsUnverified = false,
        ...meta
      } = action.payload ?? {}
      const approvalTransportUncertain = markPendingApprovalsUnverified
        || meta.serverConnectionState === 'reconnecting' || meta.serverConnectionState === 'cancelling'
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== targetSessionId || s.messages.length === 0) return s
          const msgs = [...s.messages]
          const messageIndex = action.messageId ? msgs.findIndex((message) => message.id === action.messageId) : msgs.length - 1
          if (messageIndex < 0) return s
          const last = msgs[messageIndex]
          if (last.role !== 'assistant') return s
          const cursor = applyStreamCursor(last, action)
          if (cursor.ignored) return s
          const timedMeta = clearRecoveredRetryFallback(cursor.meta, preserveModelActivityTiming(cursor.meta, meta))
          const finalizedMeta = finalizeRunningToolCalls({ ...cursor.meta, ...timedMeta }, finalizer)
          // The turn is over: it stops waiting for a decision. This lands in
          // the same fenced update as the terminal event, so an event from
          // another turn or an older sequence cannot clear what this message
          // is still waiting for - and nothing is decided here.
          const nextMeta = clearPendingApprovals
            ? withoutPendingApprovals(finalizedMeta)
            : approvalTransportUncertain ? markApprovalsUnverified(finalizedMeta) : finalizedMeta
          const settledMeta = Object.hasOwn(nextMeta, 'retainedLocalFiles')
            ? {
                ...nextMeta,
                retainedLocalFiles: removeVerifiedLocalFilesFromRetained(
                  nextMeta.retainedLocalFiles,
                  nextMeta.verifiedLocalFiles,
                ),
              }
            : nextMeta
          msgs[messageIndex] = { ...last, meta: settledMeta }
          return { ...s, messages: msgs, updatedAt: Date.now() }
        }),
      }
    }

    case 'APPEND_TOOL_CALL_TO_LAST_MESSAGE': {
      // payload: { id, name, arguments, status, result, error, approvalAuthorization }
      const targetSessionId = action.sessionId || state.activeSessionId
      if (!targetSessionId) return state
      const entry = action.payload
      if (!entry) return state
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== targetSessionId || s.messages.length === 0) return s
          const msgs = [...s.messages]
          const messageIndex = action.messageId ? msgs.findIndex((message) => message.id === action.messageId) : msgs.length - 1
          if (messageIndex < 0) return s
          const last = msgs[messageIndex]
          if (last.role !== 'assistant') return s
          const cursor = applyStreamCursor(last, action)
          if (cursor.ignored) return s
          const existingMeta = cursor.meta
          const existingCalls = Array.isArray(existingMeta.toolCalls) ? existingMeta.toolCalls : []
          const idx = existingCalls.findIndex((c) => c.id === entry.id)
          let nextCalls
          if (idx === -1) {
            // ★ \u8bb0\u4e0b\u8fd9\u6b21\u5de5\u5177\u8c03\u7528\u53d1\u751f\u65f6\u6b63\u6587\u5df2\u7ecf\u5199\u5230\u54ea —— \u6709\u4e86\u8fd9\u4e2a\u951a\u70b9,
            // \u6e32\u67d3\u65f6\u624d\u80fd\u628a「\u8bf4\u7684\u8bdd」\u548c「\u505a\u7684\u4e8b」\u6309\u771f\u5b9e\u5148\u540e\u987a\u5e8f\u4ea4\u9519\u6392\u5217。
            // \u4ee5\u524d\u53ea\u5b58\u4e00\u4e2a toolCalls \u6570\u7ec4,\u6e32\u67d3\u53ea\u80fd\u6574\u5757\u5806\u5728\u6b63\u6587\u524d\u9762,
            // \u7528\u6237\u8bfb\u8d77\u6765\u5c31\u662f「\u5148\u7ed9\u7ed3\u8bba\u540e\u5e72\u6d3b」,\u987a\u5e8f\u662f\u53cd\u7684。
            nextCalls = [...existingCalls, { ...entry, textOffset: (last.content || '').length }]
          } else {
            nextCalls = existingCalls.slice()
            nextCalls[idx] = { ...nextCalls[idx], ...entry }
          }
          msgs[messageIndex] = {
            ...last,
            meta: {
              ...existingMeta,
              ...clearRecoveredRetryFallback(existingMeta, action.meta || {}, { forceOnProgress: true }),
              toolCalls: stripLegacyUnconfirmedTools(nextCalls),
            },
          }
          return { ...s, messages: msgs, updatedAt: Date.now() }
        }),
      }
    }

    case 'UPDATE_TOOL_CALL_APPROVAL': {
      // payload: { approvalId?, toolName?, pending? }
      // Match requests only by approval id. A decision can't establish that
      // any tool ran, and a tool name can't establish which step was waiting.
      const targetSessionId = action.sessionId || state.activeSessionId
      if (!targetSessionId) return state
      const entry = action.payload
      if (!entry) return state
      const approvalId = String(entry.approvalId || '').trim()
      const toolName = String(entry.toolName || '').trim()
      const pendingAction = String(entry.pending || '')
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== targetSessionId || s.messages.length === 0) return s
          const msgs = [...s.messages]
          const messageIndex = action.messageId ? msgs.findIndex((m) => m.id === action.messageId) : msgs.length - 1
          if (messageIndex < 0) return s
          const last = msgs[messageIndex]
          if (last.role !== 'assistant') return s
          const cursor = applyStreamCursor(last, action)
          if (cursor.ignored) return s
          const existingMeta = cursor.meta
          if (pendingAction === 'verified') {
            const previous = existingMeta.pendingApprovals?.[approvalId]
            if (!previous?.unverified || existingMeta.serverConnectionState !== 'connected') return s
            const pendingApprovals = { ...existingMeta.pendingApprovals, [approvalId]: { ...previous } }
            delete pendingApprovals[approvalId].unverified
            msgs[messageIndex] = { ...last, meta: { ...existingMeta, pendingApprovals } }
            return { ...s, messages: msgs }
          }
          const pendingApprovals = pendingApprovalSet(existingMeta.pendingApprovals, {
            action: pendingAction, approvalId, toolName,
          })
          const nextMeta = { ...existingMeta }
          const startedAt = existingMeta.pendingApprovals?.[approvalId]?.startedAt
          if (pendingAction === 'open' && approvalId && Number.isFinite(action.approvalAt)) {
            pendingApprovals[approvalId].startedAt = startedAt ?? action.approvalAt
          } else if (pendingAction === 'closed' && Number.isFinite(startedAt) && action.approvalAt > startedAt) {
            nextMeta.approvalIntervals = [...(existingMeta.approvalIntervals || []), { startedAt, completedAt: action.approvalAt }]
          }
          if (Array.isArray(existingMeta.toolCalls)) nextMeta.toolCalls = stripLegacyUnconfirmedTools(existingMeta.toolCalls)
          if (Object.keys(pendingApprovals).length) nextMeta.pendingApprovals = pendingApprovals
          else delete nextMeta.pendingApprovals
          msgs[messageIndex] = { ...last, meta: nextMeta }
          return { ...s, messages: msgs, updatedAt: Date.now() }
        }),
      }
    }

    case 'APPEND_TOOL_CALL_OUTPUT': {
      // payload: { id, name, chunk, stream }
      const targetSessionId = action.sessionId || state.activeSessionId
      if (!targetSessionId) return state
      const entry = action.payload
      if (!entry || typeof entry.chunk !== 'string' || !entry.chunk) return state
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== targetSessionId || s.messages.length === 0) return s
          const msgs = [...s.messages]
          const messageIndex = action.messageId ? msgs.findIndex((message) => message.id === action.messageId) : msgs.length - 1
          if (messageIndex < 0) return s
          const last = msgs[messageIndex]
          if (last.role !== 'assistant') return s
          const existingMeta = last.meta || {}
          const existingCalls = Array.isArray(existingMeta.toolCalls) ? existingMeta.toolCalls : []
          const idx = existingCalls.findIndex((c) => c.id === entry.id)
          if (idx === -1) return s
          const nextCalls = existingCalls.slice()
          const existing = nextCalls[idx]
          if (existing?.status !== TOOL_CALL_STATUS.RUNNING) return s
          const appended = `${existing.liveOutput || ''}${entry.chunk}`
          nextCalls[idx] = {
            ...existing,
            liveOutput: appended.length > TOOL_LIVE_OUTPUT_CHAR_LIMIT
              ? appended.slice(-TOOL_LIVE_OUTPUT_CHAR_LIMIT)
              : appended,
            liveStream: entry.stream || existing.liveStream || 'stdout',
          }
          msgs[messageIndex] = { ...last, meta: { ...existingMeta, toolCalls: nextCalls } }
          return { ...s, messages: msgs, updatedAt: Date.now() }
        }),
      }
    }

    case 'FINALIZE_RUNNING_TOOL_CALLS': {
      const targetSessionId = action.sessionId || state.activeSessionId
      if (!targetSessionId) return state
      const status = action.payload?.status === TOOL_CALL_STATUS.ERROR
        ? TOOL_CALL_STATUS.ERROR
        : TOOL_CALL_STATUS.CANCELLED
      return {
        ...state,
        sessions: state.sessions.map((session) => {
          if (session.id !== targetSessionId || session.messages.length === 0) return session
          const messages = [...session.messages]
          const messageIndex = action.messageId
            ? messages.findIndex((message) => message.id === action.messageId)
            : messages.length - 1
          if (messageIndex < 0) return session
          const message = messages[messageIndex]
          if (message.role !== 'assistant') return session
          const meta = message.meta || {}
          const calls = Array.isArray(meta.toolCalls) ? meta.toolCalls : []
          let changed = false
          const nextCalls = calls.map((call) => {
            if (call?.status !== TOOL_CALL_STATUS.RUNNING) return call
            changed = true
            return {
              ...call,
              status,
              ...(status === TOOL_CALL_STATUS.ERROR
                ? {
                    error: action.payload?.error || call.error || 'Turn ended before the tool returned a result',
                    errorCode: action.payload?.errorCode || call.errorCode || 'TURN_TERMINATED',
                  }
                : {}),
            }
          })
          if (!changed) return session
          // A step that ends with the turn keeps its own outcome; the
          // "cannot be confirmed" mark was only about an open decision.
          const projectedCalls = stripLegacyUnconfirmedTools(nextCalls)
          messages[messageIndex] = { ...message, meta: { ...meta, toolCalls: projectedCalls } }
          return { ...session, messages, updatedAt: Date.now() }
        }),
      }
    }

    default:
      return null
  }
}
