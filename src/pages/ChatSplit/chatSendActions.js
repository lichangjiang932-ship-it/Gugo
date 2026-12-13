import { describeAttachmentPrompt } from '../../lib/attachments.js'
import { isLoggedInLocally } from '../../lib/accountClient.js'
import { parseSlashCommandInput } from '../../lib/slashCommandRegistry.js'
import { getSlashActionCopy } from '../../lib/slashCoreCommands.js'
import { attachmentSendState } from '../../lib/chatAttachmentUpload.js'
import { applyAcceptedChatDraft } from './chatAcceptedDraft.js'
import { isChatCompositionEvent, shouldSubmitChatKey } from './chatComposerKeyGuard.js'

const LOCAL_UI_SLASH_COMMANDS = new Set(['pet', 'status', 'mcp', 'help', 'context', 'copy', 'feedback', 'mode', 'plan', 'model'])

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

  const handleSend = async () => {
    const typedContent = input.trim()
    if (!typedContent && attachments.length === 0) return
    if (!isLoggedInLocally()) {
      showAuthenticationRequired()
      return
    }
    if (showPendingDirectoryGuidance(typedContent)) return
    const parsedSlash = parseSlashCommandInput(typedContent)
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
    if (isGenerating) {
      if (slashEntry && slashEntry.kind !== 'skill') {
        setWorkbenchMessage(slashCopy.notices.blockedWhileRunning.replace('{name}', slashEntry.name))
        return
      }
      if (!typedContent) {
        setWorkbenchMessage(t('chatSteering.textOnly'))
        toast?.info?.(t('chatSteering.textOnly'))
        return
      }
      const steered = await steerActiveTurn(typedContent)
      if (steered !== 'fallback') return
      // The active turn settled or paused right as the user hit Send; route
      // the latest message into post-pause resume or a fresh turn instead of
      // dropping it.
      if (continueSameTaskAvailable && typeof handleContinueSameTask === 'function'
        && attachments.length === 0 && !slashEntry) {
        handleContinueSameTask({ response: typedContent })
        return
      }
    }
    if (slashEntry?.kind === 'skill' && !String(parsedSlash.args || '').trim() && attachments.length === 0) {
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
    if (continueSameTaskAvailable && typeof handleContinueSameTask === 'function'
      && typedContent && attachments.length === 0 && !slashEntry) {
      inputRef.current = ''
      setInput('')
      if (state.activeSessionId) {
        dispatch({ type: 'SET_SESSION_DRAFT', payload: { sessionId: state.activeSessionId, text: '' } })
      }
      handleContinueSameTask({ response: typedContent })
      return
    }
    const inputSnapshot = input
    const currentAttachments = [...attachments]
    const draftSessionId = state.activeSessionId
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
          sentAttachments: currentAttachments,
          setAttachments,
          setInput,
        })
      },
    )
  }

  const handleKeyDown = (event) => {
    if (isChatCompositionEvent(event)) return
    if (navigateInputHistory(event)) return
    if (shouldSubmitChatKey(event)) {
      event.preventDefault()
      handleSend()
    }
  }

  return { handleKeyDown, handleSend, handleWorkbenchSend }
}
