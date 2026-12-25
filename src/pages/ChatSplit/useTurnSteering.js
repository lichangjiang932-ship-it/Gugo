import { useCallback, useRef } from 'react'
import { steerServerTurn } from '../../lib/turnClient.js'
import { getTurnRun } from './turnRunRegistry.js'
import { chatSendOwnerScope, chatSendScope } from './chatSendScope.js'
import { latestStreamResumeMessage } from './streamResumeState.js'

function normalizeText(value) {
  return String(value || '').trim()
}

export function mergeSteeringDraft(sentContent, currentDraft) {
  const sent = normalizeText(sentContent)
  const current = String(currentDraft || '').trim()
  if (!sent) return current
  if (!current || current === sent) return sent
  return `${sent}\n\n${current}`
}

/**
 * "No, and do this instead" (Claude Code): a refusal that carries a note sends
 * the note as steering first. The loop claims steering before its next model
 * request — the same round in which the model reads the refusal — so the two
 * arrive together. A refusal without a note, and every approval, goes straight
 * through.
 */
export function createRefusalWithFeedback({ resolveToolApproval, steerActiveTurn }) {
  let inFlight = false
  return (decision) => {
    const feedback = decision?.approved === false ? normalizeText(decision.feedback) : ''
    if (!feedback) return resolveToolApproval(decision)
    if (inFlight) return false
    inFlight = true
    return Promise.resolve(steerActiveTurn(feedback, { keepDraft: true }))
      .then((sent) => {
        if (sent === false) return false
        return resolveToolApproval({ approved: false })
      })
      .catch(() => resolveToolApproval({ approved: false }))
      .finally(() => { inFlight = false })
  }
}

export function resolveSteeringTarget({ sessionId, messages = [], run = null } = {}) {
  const normalizedSessionId = normalizeText(sessionId)
  if (!normalizedSessionId) return null
  const assistant = [...(Array.isArray(messages) ? messages : [])].reverse().find((message) => (
    message?.role === 'assistant'
      && message?.meta?.streaming === true
      && normalizeText(message?.meta?.serverTurnId)
  ))
  const turnId = normalizeText(assistant?.meta?.serverTurnId || run?.turnId)
  if (!turnId) return null
  return {
    sessionId: normalizedSessionId,
    turnId,
    assistantMessageId: normalizeText(assistant?.id) || `${turnId}:assistant`,
  }
}

export default function useTurnSteering({
  dispatch,
  inputRef,
  setInput,
  setWorkbenchMessage,
  stateRef,
  t,
}) {
  const pendingScopesRef = useRef(new Set())
  const uncertainRequestsRef = useRef(new Map())

  return useCallback((rawContent, { keepDraft = false, retryOnly = false, isDraftEdited, draftText } = {}) => {
    const content = normalizeText(rawContent)
    if (!content) return retryOnly ? null : false
    const state = stateRef.current
    const ownerScope = chatSendOwnerScope(state)
    const scope = chatSendScope(state)
    const sessionId = normalizeText(state?.activeSessionId)
    const requestKey = JSON.stringify([scope, keepDraft, content])
    const retry = uncertainRequestsRef.current.get(requestKey)
    if (retryOnly && !retry) return null
    if (pendingScopesRef.current.has(scope)) return false
    const session = state?.sessions?.find((item) => item.id === sessionId)
    const target = retry || resolveSteeringTarget({
      sessionId,
      messages: session?.messages,
      run: getTurnRun(sessionId),
    })
    if (!target) return false

    const clientRequestId = retry?.clientRequestId
      || (crypto.randomUUID?.() ?? 'steer-' + Date.now() + '-' + Math.random().toString(36).slice(2))
    const draftSnapshot = inputRef.current
    const sameScope = () => chatSendScope(stateRef.current) === scope
    const sameTurn = () => {
      const live = getTurnRun(sessionId)
      const current = stateRef.current?.sessions?.find(item => item.id === sessionId)
      return (live?.turnId || latestStreamResumeMessage(current?.messages)?.meta?.serverTurnId) === target.turnId
    }
    uncertainRequestsRef.current.set(requestKey, { ...target, clientRequestId })
    pendingScopesRef.current.add(scope)

    return (async () => {
      try {
        const receipt = await steerServerTurn({
          sessionId, turnId: target.turnId, content, clientRequestId,
        })
        // A malformed success response is just as uncertain as a lost response.
        // Keep the same request id so a manual retry can resolve, not duplicate it.
        if (!normalizeText(receipt?.messageId) || receipt.sessionId !== sessionId
          || receipt.turnId !== target.turnId || receipt.clientRequestId !== clientRequestId
          || receipt.content !== content || (receipt.userId && state.user?.id && receipt.userId !== state.user.id)) {
          if (sameScope()) setWorkbenchMessage(t('chatSteering.failed'))
          return false
        }
        uncertainRequestsRef.current.delete(requestKey)
        if (chatSendOwnerScope(stateRef.current) !== ownerScope) return true
        dispatch({
          type: 'INSERT_STEERING_MESSAGE',
          payload: {
            id: receipt.messageId,
            sessionId,
            turnId: target.turnId,
            beforeMessageId: target.assistantMessageId,
            clientRequestId,
            content,
            createdAt: Number(receipt.createdAt) || Date.now(),
          },
        })
        if (sameScope() && sameTurn()) {
          // Approval-card feedback owns no composer draft. A late receipt also
          // cannot clear newer typing, a switched conversation, or its attachments.
          if (!keepDraft && !isDraftEdited?.() && normalizeText(draftSnapshot) === normalizeText(draftText ?? content) && inputRef.current === draftSnapshot) {
            inputRef.current = ''
            setInput('')
            dispatch({ type: 'SET_SESSION_DRAFT', payload: { sessionId, text: '' } })
          }
          setWorkbenchMessage(t('chatSteering.sent'))
        }
        return true
      } catch (error) {
        const code = String(error?.code || '').trim().toUpperCase()
        const settled = Number(error?.status) === 409 && (
          code === 'TURN_STEERING_INBOX_CLOSED'
          || code === 'TURN_STEERING_TURN_FINISHED'
          || code === 'TURN_STEERING_TURN_INACTIVE'
        )
        if (settled) {
          uncertainRequestsRef.current.delete(requestKey)
          if (!keepDraft) return { kind: 'steering-not-accepted', scope, sessionId, turnId: target.turnId }
        }
        if (sameScope()) setWorkbenchMessage(t('chatSteering.failed'))
        return false
      } finally {
        pendingScopesRef.current.delete(scope)
      }
    })()
  }, [dispatch, inputRef, setInput, setWorkbenchMessage, stateRef, t])
}
