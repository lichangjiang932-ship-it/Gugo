import { useEffect, useRef } from 'react'
import { writeContextUsageVisible, writeDesktopPetVisible, writeWorkbenchOpen } from '../../lib/chatUiPreferences.js'
import { deriveDesktopPetStatus } from './desktopPetState.js'
import { getTurnRun, subscribeTurnRuns } from './turnRunRegistry.js'
import { normalizeDraftAttachments, readSessionDraft } from '../../lib/chatDrafts.js'

export default function useChatSessionLifecycle({
  abortCtrlRef,
  attachments,
  desktopPetVisible,
  directoryApproval,
  dispatch,
  input,
  isGenerating,
  messages,
  onSessionChange,
  preserveAttachmentsForSessionRef,
  setAttachments,
  setDesktopPetVisible,
  setIsGenerating,
  setInput,
  setWorkbenchMessage,
  showContextUsage,
  state,
  toolApproval,
  workbenchOpen,
}) {
  const abortSessionIdRef = useRef(state.activeSessionId)
  const newDraftVersionRef = useRef(state.newDraftVersion)
  const previousSessionIdRef = useRef(state.activeSessionId)
  const activeSessionIdRef = useRef(state.activeSessionId)
  const lastPetVisibleRef = useRef(desktopPetVisible)
  const lastPetStatusKeyRef = useRef('')
  const inputRef = useRef(input)
  const attachmentsRef = useRef(attachments)
  useEffect(() => { inputRef.current = input }, [input])
  useEffect(() => { attachmentsRef.current = attachments }, [attachments])
  useEffect(() => { activeSessionIdRef.current = state.activeSessionId }, [state.activeSessionId])
  useEffect(() => () => {
    const sessionId = activeSessionIdRef.current
    const action = sessionId
      ? { type: 'SET_SESSION_DRAFT', payload: {
          sessionId,
          text: inputRef.current,
          attachments: normalizeDraftAttachments(attachmentsRef.current),
        } }
      : { type: 'SET_DRAFT_INPUT', payload: inputRef.current }
    dispatch(action)
  }, [dispatch])
  useEffect(() => writeContextUsageVisible(showContextUsage), [showContextUsage])
  useEffect(() => writeWorkbenchOpen(workbenchOpen), [workbenchOpen])
  useEffect(() => {
    if (lastPetVisibleRef.current === desktopPetVisible) return
    lastPetVisibleRef.current = desktopPetVisible
    writeDesktopPetVisible(desktopPetVisible)
    window.gugoDesktop?.setPetVisible(desktopPetVisible).catch(() => {})
  }, [desktopPetVisible])
  useEffect(() => {
    const onVisibility = (event) => {
      if (typeof event?.detail?.visible === 'boolean') {
        lastPetVisibleRef.current = event.detail.visible
        setDesktopPetVisible(event.detail.visible)
      }
    }
    window.addEventListener('gugo:desktop-pet-visibility', onVisibility)
    return () => window.removeEventListener('gugo:desktop-pet-visibility', onVisibility)
  }, [setDesktopPetVisible])
  useEffect(() => {
    const status = deriveDesktopPetStatus({
      isGenerating,
      messages,
      tasks: state.tasks,
      activeSessionId: state.activeSessionId,
      toolApproval,
      directoryApproval,
      permRequest: state.permRequest,
    })
    const statusKey = `${status.kind}:${status.tool || ''}`
    if (lastPetStatusKeyRef.current === statusKey) return
    lastPetStatusKeyRef.current = statusKey
    window.gugoDesktop?.updatePetStatus(status).catch(() => {})
  }, [directoryApproval, isGenerating, messages, state.activeSessionId, state.permRequest, state.tasks, toolApproval])
  useEffect(() => {
    if (newDraftVersionRef.current === state.newDraftVersion) return
    newDraftVersionRef.current = state.newDraftVersion
    setInput('')
    setAttachments([])
    setWorkbenchMessage('')
  }, [setAttachments, setInput, setWorkbenchMessage, state.newDraftVersion])
  useEffect(() => {
    if (!state.draftInput) return undefined
    const draftInput = state.draftInput
    const timer = window.setTimeout(() => {
      setInput(draftInput)
      dispatch({ type: 'SET_DRAFT_INPUT', payload: '' })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [dispatch, setInput, state.draftInput])
  useEffect(() => {
    abortSessionIdRef.current = state.activeSessionId
    const syncActiveTurn = () => {
      const run = getTurnRun(state.activeSessionId)
      abortCtrlRef.current = run?.controller || null
      setIsGenerating(Boolean(run))
    }
    syncActiveTurn()
    return subscribeTurnRuns(syncActiveTurn)
  }, [abortCtrlRef, setIsGenerating, state.activeSessionId])
  useEffect(() => {
    const previousId = previousSessionIdRef.current
    const nextId = state.activeSessionId
    if (previousId === nextId) return
    onSessionChange?.({ previousId, nextId })
    const preserveAttachments = previousId == null
      && preserveAttachmentsForSessionRef?.current === nextId
    if (preserveAttachmentsForSessionRef?.current === nextId) {
      preserveAttachmentsForSessionRef.current = null
    }
    if (previousId) dispatch({ type: 'SET_SESSION_DRAFT', payload: {
      sessionId: previousId,
      text: inputRef.current,
      attachments: normalizeDraftAttachments(attachmentsRef.current),
    } })
    const nextDraft = readSessionDraft((state.sessionDrafts || {})[nextId])
    setInput(nextDraft.text)
    if (!preserveAttachments) setAttachments(nextDraft.attachments)
    previousSessionIdRef.current = nextId
  }, [dispatch, onSessionChange, preserveAttachmentsForSessionRef, setAttachments, setInput, state.activeSessionId, state.sessionDrafts])
  useEffect(() => {
    if (!state.activeSessionId) return undefined
    const timer = window.setTimeout(() => dispatch({
      type: 'SET_SESSION_DRAFT',
      payload: {
        sessionId: state.activeSessionId,
        text: input,
        attachments: normalizeDraftAttachments(attachments),
      },
    }), 250)
    return () => window.clearTimeout(timer)
  }, [attachments, dispatch, input, state.activeSessionId])
  return { abortSessionIdRef, attachmentsRef, inputRef }
}
