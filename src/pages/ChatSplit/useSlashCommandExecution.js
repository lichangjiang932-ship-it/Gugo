import { useCallback } from 'react'
import { recordChatFeedback } from '../../lib/evolutionClient.js'
import { createJob } from '../../lib/jobClient.js'
import { compressSession } from '../../lib/compactionClient.js'
import { getSlashActionCopy } from '../../lib/slashCoreCommands.js'

const BLOCKED_WHILE_GENERATING = new Set(['init', 'compact', 'continue', 'new', 'clear', 'goals'])

export default function useSlashCommandExecution({
  changeApprovalMode,
  dispatch,
  isGenerating = false,
  lang = 'en',
  modelConfigRevision,
  modelName,
  modelOptions = [],
  modelProviderId,
  modelReadiness,
  navigate,
  onModelUnavailable,
  onOpenModelPicker,
  onSelectModel,
  runBudgetCommand,
  setDesktopPetVisible,
  setInput,
  setShowContextUsage,
  showContextUsage,
  setSlashInlinePanel,
  setWorkbenchMessage,
  slashRegistry,
  stateRef,
  triggerSendFlow,
  workspacePath,
}) {
  return useCallback(async (entry, args = '') => {
    if (!entry) return false
    const copy = getSlashActionCopy(lang)
    if (isGenerating && entry.kind !== 'skill' && BLOCKED_WHILE_GENERATING.has(entry.name)) {
      setWorkbenchMessage(copy.notices.blockedWhileRunning.replace('{name}', entry.name))
      return false
    }
    if (entry.requiresModel && modelReadiness?.canSend === false) {
      onModelUnavailable?.(modelReadiness)
      return false
    }
    slashRegistry.recordRecent(entry.name)
    if (entry.kind === 'skill') {
      setSlashInlinePanel(null)
      setInput(`/${entry.name} `)
      return true
    }
    try {
      const previousSessionId = stateRef.current.activeSessionId
      setSlashInlinePanel(null)
      setInput('')
      if (previousSessionId) {
        dispatch({ type: 'SET_SESSION_DRAFT', payload: { sessionId: previousSessionId, text: '' } })
      }
      const result = await entry.handler(args, {
        dispatch,
        getState: () => stateRef.current,
        listCommands: () => slashRegistry.listCommands(),
        modelOptions,
        selectModel: onSelectModel,
        openModelPicker: onOpenModelPicker,
        setContextUsageVisible: (visible) => setShowContextUsage?.(Boolean(visible)),
        toggleContextUsage: () => {
          const nextValue = !showContextUsage
          setShowContextUsage?.(nextValue)
          return nextValue
        },
        triggerSendFlow,
        navigate,
        openStatus: () => setSlashInlinePanel('status'),
        openMcp: () => setSlashInlinePanel('mcp'),
        openFeedback: () => setSlashInlinePanel('feedback'),
        openGoals: () => setSlashInlinePanel('goals'),
        runBudgetCommand,
        compactSession: (options) => compressSession({
          ...options,
          modelName,
          modelProviderId,
          modelConfigRevision,
        }),
        createGoalJob: (goal, options) => createJob(goal, {
          ...options,
          modelName,
          providerId: modelProviderId,
          workspacePath,
        }),
        setPetVisible: (visible) => setDesktopPetVisible(Boolean(visible)),
        togglePet: () => setDesktopPetVisible((visible) => !visible),
        setApprovalMode: changeApprovalMode,
        recordFeedback: (value) => recordChatFeedback(value, stateRef.current.activeSessionId),
      })
      if (result && typeof result === 'object' && Object.hasOwn(result, 'input')) {
        const nextInput = String(result.input || '')
        setInput(nextInput)
        if (stateRef.current.activeSessionId) dispatch({ type: 'SET_SESSION_DRAFT', payload: { sessionId: stateRef.current.activeSessionId, text: nextInput } })
        if (typeof result.notice === 'string' && result.notice) setWorkbenchMessage(result.notice)
        return true
      }
      if (entry.source === 'plugin') {
        setInput(result || `# ${entry.meta?.displayName || entry.name}\n`)
        return true
      }
      if (typeof result === 'string' && result) setWorkbenchMessage(result)
      return true
    } catch (error) {
      setWorkbenchMessage(error?.message || copy.notices.commandFailed)
      return true
    }
  }, [
    changeApprovalMode, dispatch, isGenerating, lang, modelConfigRevision, modelName, modelOptions,
    modelProviderId, modelReadiness, navigate, onModelUnavailable, onOpenModelPicker, onSelectModel,
    setDesktopPetVisible, setInput, setShowContextUsage, showContextUsage, setSlashInlinePanel, setWorkbenchMessage,
    runBudgetCommand, slashRegistry, stateRef, triggerSendFlow, workspacePath,
  ])
}
