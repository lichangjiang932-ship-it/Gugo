import { useLayoutEffect, useRef } from 'react'
import { describeAttachmentPrompt } from '../../lib/attachments.js'
import { isLoggedInLocally } from '../../lib/accountClient.js'
import { parseSlashCommandInput } from '../../lib/slashCommandRegistry.js'
import { getSlashActionCopy } from '../../lib/slashCoreCommands.js'
import { attachmentSendState } from '../../lib/chatAttachmentUpload.js'
import { applyAcceptedChatDraft } from './chatAcceptedDraft.js'
import { isChatCompositionEvent, shouldSubmitChatKey } from './chatComposerKeyGuard.js'
import { chatSendScope } from './chatSendScope.js'
import { isRecoverableServerMessage, latestUserPausedTurn } from './serverTurnResumePolicy.js'
import { latestStreamResumeMessage } from './streamResumeState.js'
import { hasTurnRun } from './turnRunRegistry.js'

const LOCAL_UI_SLASH_COMMANDS = new Set(['pet', 'status', 'mcp', 'help', 'context', 'copy', 'feedback', 'mode', 'plan', 'model', 'effort', 'budget'])

function steeringFollowUpRoute(state, fallback) {
  if (chatSendScope(state) !== fallback.scope || state.activeSessionId !== fallback.sessionId
    || hasTurnRun(fallback.sessionId)) return null
  const messages = state.sessions?.find(session => session.id === fallback.sessionId)?.messages
  const latest = latestStreamResumeMessage(messages)
  if (latest?.meta?.serverTurnId !== fallback.turnId || isRecoverableServerMessage(latest) || latest.meta.interrupted) return null
  if (latest.meta.paused) {
    const paused = latestUserPausedTurn(messages)
    return Number.isSafeInteger(paused?.pausedSequence) ? 'resume' : null
  }
  return Number.isFinite(latest.meta.turnCompletedAt) && latest.meta.turnCompletedAt > 0 ? 'send' : null
}

export function useChatSendActions({
  attachments,
  attachmentsRef,
  continueSameTaskAvailable = false,
  directoryApprovalOpen,
  dispatch,
  executeSlashEntry,
  handleContinueSameTask = null,
  input,
  inputRef,
  isGenerating,
  lang,
  modelReadiness,
  navigateInputHistory,
  setAttachments,
  setInput,
  setWorkbenchMessage,
  showAuthenticationRequired,
  showModelUnavailable,
  showPendingDirectoryGuidance,
  slashRegistry,
  state,
  stateRef,
  steerActiveTurn,
  t,
  toast = null,
  triggerSendFlow,
}) {
  const latestSendRef = useRef(null)
  // A new conversation has no session draft until the first ACK. Each send
  // retains its own editor snapshot when navigation replaces the current one.
  const newDraftRef = useRef(null)
  const scope = chatSendScope(state)
  useLayoutEffect(() => {
    if (state.activeSessionId) {
      newDraftRef.current = null
      return
    }
    if (newDraftRef.current?.scope !== scope) newDraftRef.current = { scope }
    newDraftRef.current.input = input
    newDraftRef.current.attachments = attachments
  }, [scope, state.activeSessionId, input, attachments])
  const handleWorkbenchSend = async (content) => {
    if (!isLoggedInLocally()) {
      showAuthenticationRequired()
      return false
    }
    if (!modelReadiness.canSend) {
      showModelUnavailable(modelReadiness)
      return false
    }
    return triggerSendFlow(content)
  }

  const sendPausedGuidance = (response, fallback, onCommentsAccepted) => {
    const draftSessionId = state.activeSessionId
    const scope = chatSendScope(state)
    handleContinueSameTask({ response, onAccepted: () => {
      onCommentsAccepted?.()
      const current = stateRef.current
      if (!draftSessionId || chatSendScope(current) !== scope || inputRef.current !== input) return
      if (fallback) {
        const messages = current.sessions?.find(session => session.id === draftSessionId)?.messages
        if (latestStreamResumeMessage(messages)?.meta?.serverTurnId !== fallback.turnId) return
      }
      inputRef.current = ''
      setInput('')
      dispatch({ type: 'SET_SESSION_DRAFT', payload: { sessionId: draftSessionId, text: '' } })
    } })
  }

  const send = async (fallback = null, options = {}) => {
    const { onReceipt, isDraftEdited, commentText, onCommentsAccepted } = options
    const originalDraftIsCurrent = () => !fallback || (
      !isDraftEdited?.() && chatSendScope(stateRef.current) === fallback.scope
      && input === fallback.input && inputRef.current === fallback.input
      && attachments === fallback.attachments && attachmentsRef.current === fallback.attachments
    )
    const fallbackRoute = fallback && steeringFollowUpRoute(stateRef.current, fallback)
    if (fallback && (!originalDraftIsCurrent() || !fallbackRoute)) {
      if (chatSendScope(stateRef.current) === fallback.scope) {
        setWorkbenchMessage(t(hasTurnRun(fallback.sessionId) ? 'chatSteering.turnRunning' : 'chatSteering.failed'))
      }
      return
    }
    const typedContent = [input.trim(), commentText].filter(Boolean).join('\n\n')
    if (!typedContent && attachments.length === 0) return
    if (!isLoggedInLocally()) {
      showAuthenticationRequired()
      return
    }
    if (showPendingDirectoryGuidance(typedContent)) return
    const parsedSlash = parseSlashCommandInput(input.trim())
    const slashEntry = parsedSlash ? slashRegistry?.getCommand?.(parsedSlash.name) : null
    const slashCopy = getSlashActionCopy(lang)
    const looksLikeFilePath = /^\/[a-z0-9_.-]+\//i.test(typedContent)
    if (parsedSlash && !slashEntry && !looksLikeFilePath) {
      setWorkbenchMessage(slashCopy.notices.unknownCommand.replace('{name}', parsedSlash.name))
      return
    }
    if (slashEntry && slashEntry.kind !== 'skill' && LOCAL_UI_SLASH_COMMANDS.has(slashEntry.name)) {
      setInput('')
      executeSlashEntry(slashEntry, parsedSlash.args)
      return
    }
    if (isGenerating && !fallback) {
      if (slashEntry && slashEntry.kind !== 'skill') {
        setWorkbenchMessage(slashCopy.notices.blockedWhileRunning.replace('{name}', slashEntry.name))
        return
      }
      if (!typedContent) {
        setWorkbenchMessage(t('chatSteering.textOnly'))
        toast?.info?.(t('chatSteering.textOnly'))
        return
      }
    }
    if (!fallback && typedContent && (!slashEntry || slashEntry.kind === 'skill')) {
      // While idle, this only reconciles a previous uncertain send using its
      // original steering id. It does not make a new steering request.
      const result = steerActiveTurn?.(typedContent, {
        retryOnly: !isGenerating, isDraftEdited,
        ...(commentText && { draftText: input }),
      })
      const steered = result?.then ? await result : result
      if (steered?.kind === 'steering-not-accepted') {
        return latestSendRef.current?.({ ...steered, input, attachments }, options)
      }
      if (steered === true && commentText) onCommentsAccepted?.()
      if (isGenerating || steered !== null && steered !== undefined) return
    }
    if (!commentText && slashEntry?.kind === 'skill' && !String(parsedSlash.args || '').trim() && attachments.length === 0) {
      setWorkbenchMessage(slashCopy.notices.skillPromptRequired.replace('{name}', slashEntry.name))
      setInput(`/${slashEntry.name} `)
      return
    }
    if (directoryApprovalOpen) {
      setWorkbenchMessage(t('chatSteering.directoryAuthorizationRequired'))
      toast?.info?.(t('chatSteering.directoryAuthorizationRequired'))
      return
    }
    const attachmentState = attachmentSendState(attachments)
    if (attachmentState.uploading) {
      setWorkbenchMessage(t('chatAttachments.waitingForUploads'))
      toast?.info?.(t('chatAttachments.waitingForUploads'))
      return
    }
    if (attachmentState.failed) {
      setWorkbenchMessage(t('chatAttachments.removeFailed'))
      toast?.info?.(t('chatAttachments.removeFailed'))
      return
    }
    if (slashEntry && slashEntry.kind !== 'skill') {
      if (slashEntry.requiresModel && !modelReadiness.canSend) {
        showModelUnavailable(modelReadiness)
        return
      }
      setInput('')
      executeSlashEntry(slashEntry, parsedSlash.args)
      return
    }
    if (!modelReadiness.canSend) {
      showModelUnavailable(modelReadiness)
      return
    }
    if ((!fallback || fallbackRoute === 'resume') && continueSameTaskAvailable
      && typeof handleContinueSameTask === 'function' && typedContent && attachments.length === 0 && !slashEntry) {
      sendPausedGuidance(typedContent, fallback, onCommentsAccepted)
      return
    }
    // A pause must never turn into new work when its resume UI is not ready.
    if (fallbackRoute === 'resume') {
      setWorkbenchMessage(t('chatSteering.failed'))
      return
    }
    const inputSnapshot = input
    const currentAttachments = [...attachments]
    const draftSessionId = state.activeSessionId
    const newDraft = newDraftRef.current
    await triggerSendFlow(
      typedContent || describeAttachmentPrompt(currentAttachments, lang),
      currentAttachments,
      null,
      ({ sessionId: acceptedSessionId } = {}) => {
        applyAcceptedChatDraft({
          acceptedSessionId,
          activeSessionId: stateRef.current.activeSessionId,
          attachments: attachmentsRef.current,
          dispatch,
          draftSessionId,
          input: inputRef.current,
          inputSnapshot,
          textEdited: isDraftEdited?.(),
          sentAttachments: currentAttachments,
          setAttachments,
          setInput,
        })
      },
      fallback ? () => originalDraftIsCurrent() && steeringFollowUpRoute(stateRef.current, fallback) === 'send' : null,
      receipt => {
        if (receipt?.activate === false && newDraft?.scope === scope && !draftSessionId) {
          // Reconcile only the detached draft. No setters for the live editor.
          applyAcceptedChatDraft({
            acceptedSessionId: receipt.sessionId,
            attachments: newDraft.attachments,
            dispatch,
            input: newDraft.input,
            inputSnapshot,
            textEdited: isDraftEdited?.(),
            sentAttachments: currentAttachments,
          })
        }
        onCommentsAccepted?.(receipt)
        onReceipt?.(receipt)
      },
    )
  }

  useLayoutEffect(() => { latestSendRef.current = send })
  const handleSend = (options) => send(null, options || {})

  const handleKeyDown = (event) => {
    if (isChatCompositionEvent(event)) return
    if (navigateInputHistory(event)) return
    if (shouldSubmitChatKey(event)) {
      event.preventDefault()
      return handleSend()
    }
  }

  return { handleKeyDown, handleSend, handleWorkbenchSend }
}
