import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from '../../lib/router.jsx'
import { useAppContext } from '../../store/AppContext'
import { writeStoredModelSelection } from '../../lib/modelSelection.js'
import { presentChatSendBlocked } from './chatSendFeedback.js'
import { streamResumeOwnerScope } from '../../lib/streamResumeDismissals.js'
import { useActiveAgent } from '../../agents/activeAgentContext.js'
import { getSlashActionCopy } from '../../lib/slashCoreCommands.js'
import { persistSlashGoals } from '../../lib/slashGoals.js'
import useResolvedSessionTodos from './useResolvedSessionTodos.js'
import useChatHeaderActions from './useChatHeaderActions.js'
import { recordChatFeedback } from '../../lib/evolutionClient.js'
import { readContextUsageVisible, readDesktopPetVisible, readWorkbenchOpen } from '../../lib/chatUiPreferences.js'
import { useToast } from '../../components/Toast.jsx'
import { useT } from '../../i18n/I18nProvider.jsx'
import usePlanCardState from './usePlanCardState.js'
import useChatOverlays from './useChatOverlays.js'
import ReviewCommentsProvider from './preview/ReviewCommentsProvider.jsx'
import ChatSplitView from './ChatSplitView.jsx'
import useInputHistory from './useInputHistory.js'
import useChatApprovals from './useChatApprovals.js'
import useDirectoryApproval from './useDirectoryApproval.js'
import useVoiceRecognition from './useVoiceRecognition.js'
import useChatSessionLifecycle from './useChatSessionLifecycle.js'
import useChatSendFlow from './useChatSendFlow.js'
import useTurnSteering, { createRefusalWithFeedback } from './useTurnSteering.js'
import useSlashCommandExecution from './useSlashCommandExecution.js'
import useAgentBudget from './useAgentBudget.js'
import { readSessionDraft } from '../../lib/chatDrafts.js'
import { getVisibleModelErrorMessage } from '../../lib/chatFlowGuards.js'
import useChatEscapePause from './useChatEscapePause.js'
import { useChatAttachmentActions } from './chatAttachmentActions.js'
import useChatCatalogState from './useChatCatalogState.js'
import { useChatReplayActions } from './chatReplayActions.js'
import { useChatSendActions } from './chatSendActions.js'
import useChatTurnRecovery from './useChatTurnRecovery.js'
import useChatWorkspaceState from './useChatWorkspaceState.js'
import useProjectFilesWorkbench from './useProjectFilesWorkbench.js'
import useWorkbenchResources from './useWorkbenchResources.js'
import useChatSessionBranches from './useChatSessionBranches.js'
export default function ChatSplit() {
  const location = useLocation()
  const navigate = useNavigate()
  const { state, dispatch, refreshAuth } = useAppContext()
  const toast = useToast()
  const { t, lang } = useT()
  const { activeAgentId: globalActiveAgentId } = useActiveAgent()
  const initialSessionDraft = readSessionDraft((state.sessionDrafts || {})[state.activeSessionId])
  const [input, setInput] = useState(() => (state.activeSessionId
    ? initialSessionDraft.text : String(state.draftInput || '')))
  const [attachments, setAttachments] = useState(() => initialSessionDraft.attachments)
  const [isGenerating, setIsGenerating] = useState(false)
  const [showContextUsage, setShowContextUsage] = useState(readContextUsageVisible)
  const [workbenchOpen, setWorkbenchOpen] = useState(readWorkbenchOpen)
  const [desktopPetVisible, setDesktopPetVisible] = useState(readDesktopPetVisible)
  const [slashInlinePanel, setSlashInlinePanel] = useState(null)
  const [showContextPanel, setShowContextPanel] = useState(false)
  const [showModelPicker, setShowModelPicker] = useState(false)
  const [authoritativeModelFailure, setAuthoritativeModelFailure] = useState(null)
  const [contextSystemPrompts, setContextSystemPrompts] = useState({})
  const abortCtrlRef = useRef(null)
  const preserveAttachmentsForSessionRef = useRef(null)
  const resumingTurnIdsRef = useRef(new Set())
  const stateRef = useRef(state)
  useEffect(() => { stateRef.current = state }, [state])
  const { workbenchMessage, setWorkbenchMessage } = useProjectFilesWorkbench()
  const {
    activeSession, activeSessionId, contextToolSpecs, effectiveAgentId,
    effectiveSelectedModel, effectiveSelectedModelProviderId, messages,
    modelOptions, modelReadiness, reloadModels, runtimeSkills, selectedContextWindow, selectedContextWindowAuthoritative,
    selectedContextWindowEstimated, selectedContextWindowKnown, selectedContextWindowSource, selectedConfigRevision,
    selectedModel, selectedModelProviderId, setSelectedModel, slashRegistry,
  } = useChatCatalogState({
    authoritativeModelFailure, globalActiveAgentId, lang, state, t,
  })
  const sessionTodos = useResolvedSessionTodos({ messages, storedTodos: activeSession?.todos })
  const {
    activateWorkspaceForTurn, draftWorkspacePath, handleWorkspaceClear,
    handleWorkspaceSelect, recentWorkspaces, selectedWorkspacePath,
    workspaceBusy, workspaceError,
  } = useChatWorkspaceState({ activeSession, activeSessionId, dispatch, state, t })
  const navigateInputHistory = useInputHistory({
    messages,
    input,
    setInput,
    sessionId: activeSessionId,
    enabled: state.inputHistoryNavigationEnabled !== false,
  })
  const approvalOwnerScope = streamResumeOwnerScope(state)
  const workbench = useWorkbenchResources({
    state, dispatch, ownerScope: approvalOwnerScope, sessionId: activeSessionId, workspacePath: selectedWorkspacePath, setWorkbenchOpen,
  })
  const approvals = useChatApprovals({
    setWorkbenchMessage,
    toast,
    t,
    ownerScope: approvalOwnerScope,
    presentationScope: JSON.stringify([approvalOwnerScope, activeSessionId || '__draft__']),
  })
  const directory = useDirectoryApproval({ lang, t, toast })
  const { handleVoice, voiceState } = useVoiceRecognition({ dispatch, input, lang, permissions: state.permissions, setInput, setMessage: setWorkbenchMessage, t })
  const { abortSessionIdRef, attachmentsRef, inputRef } = useChatSessionLifecycle({
    abortCtrlRef, attachments, desktopPetVisible, directoryApproval: directory.directoryApproval, dispatch, input, isGenerating, messages, preserveAttachmentsForSessionRef, setAttachments, setDesktopPetVisible,
    setInput, setIsGenerating, setWorkbenchMessage, showContextUsage, state, toolApproval: approvals.toolApproval,
    workbenchOpen,
  })
  const {
    handlePause, handleAuthorizeDirectoryRequest, handleDismissResume, handleResume,
    handleRejectDirectoryRequest,
    handleSideEffectResolved, recoveryOwnerScope,
    handleTurnResult, handleTurnStart, manualRetryAvailable, resumeAvailable, showPendingDirectoryGuidance, continueSameTaskAvailable, handleContinueSameTask,
  } = useChatTurnRecovery({
    abortCtrlRef, activeSessionId, approvals, dispatch, isGenerating, messages,
    resumingTurnIdsRef, setInput, setWorkbenchMessage, state, stateRef, t, toast,
  })
  const showModelUnavailable = (readiness = modelReadiness) => {
    // The picker owns the durable, actionable readiness presentation. Do not
    // also emit the same failure into the transient chat status strip: that
    // produced two competing notices for one blocked send.
    if (readiness?.authoritative) setAuthoritativeModelFailure(readiness)
    setShowModelPicker(true)
  }
  const retryModels = useCallback(() => {
    setAuthoritativeModelFailure(null)
    reloadModels()
  }, [reloadModels])
  const showAuthenticationRequired = useCallback(() => {
    window.dispatchEvent(new CustomEvent('auth:required', {
      detail: { path: '/chat', message: t('chatReliability.loginRequired') },
    }))
  }, [t])
  const showSendRejected = useCallback((error, { authenticationRefreshed = false } = {}) => {
    toast.error({
      title: t('toast.chatSendFailed'),
      body: authenticationRefreshed
        ? t('chatReliability.authenticationRefreshedResend')
        : getVisibleModelErrorMessage(error, t),
    })
  }, [t, toast])
  const showSendBlocked = useCallback(reason => presentChatSendBlocked(reason, { t, setWorkbenchMessage, toast }), [setWorkbenchMessage, t, toast])
  const agentBudget = useAgentBudget({
    state, dispatch, lang, revision: selectedConfigRevision,
    modelName: effectiveSelectedModel, modelProviderId: effectiveSelectedModelProviderId,
  })
  const triggerSendFlow = useChatSendFlow({
    abortCtrlRef, abortSessionIdRef, activateWorkspaceForTurn, attachments,
    approvalMode: approvals.approvalSettings?.mode || 'normal',
    changeApprovalMode: approvals.changeApprovalMode,
    directoryApprovalResolveRef: directory.directoryApprovalResolveRef,
    draftWorkspacePath,
    dispatch, effectiveAgentId, ensureLocalPathAccess: directory.ensureLocalPathAccess, isGenerating, modelOptions, modelReadiness,
    onAuthenticationRequired: showAuthenticationRequired, onModelCatalogChanged: reloadModels,
    onModelUnavailable: showModelUnavailable, onSendBlocked: showSendBlocked, onSendRejected: showSendRejected,
    onTurnResult: handleTurnResult,
    onTurnStart: handleTurnStart,
    onWorkspaceUnavailable: (error) => toast.error({
      title: t('chatMessages.workspaceSelectionFailed'),
      body: String(error?.message || t('chatMessages.workspaceSelectionFailed')),
    }),
    probeLocalPathAccess: directory.probeLocalPathAccess, requestServerToolApproval: approvals.requestServerToolApproval,
    dismissPendingApprovalForOwner: approvals.dismissPendingApprovalForOwner,
    dismissResolvedApproval: approvals.dismissResolvedApproval,
    refreshAuth, resolveToolApprovalForOwner: approvals.resolveToolApprovalForOwner, runtimeSkills, selectedModel,
    selectedModelProviderId, setContextSystemPrompts,
    clearToolApprovalForOwner: approvals.clearToolApprovalForOwner, lang, state, t,
  })
  const steerActiveTurn = useTurnSteering({
    dispatch, inputRef, setInput, setWorkbenchMessage, stateRef, t,
  })
  const onToolApproval = useMemo(() => createRefusalWithFeedback({
    resolveToolApproval: approvals.resolveToolApproval, steerActiveTurn,
  }), [approvals.resolveToolApproval, steerActiveTurn])
  const setModelForActiveSession = (modelName, modelProviderId = '') => {
    const normalized = String(modelName || '').trim()
    if (!normalized) return
    const normalizedProviderId = String(modelProviderId || '').trim()
    setAuthoritativeModelFailure(null)
    setSelectedModel(normalized, normalizedProviderId)
    writeStoredModelSelection({ modelName: normalized, providerId: normalizedProviderId })
    if (activeSessionId) {
      dispatch({
        type: 'SET_SESSION_MODEL',
        payload: { sessionId: activeSessionId, modelName: normalized, modelProviderId: normalizedProviderId || null },
      })
    }
  }
  const executeSlashEntry = useSlashCommandExecution({
    runBudgetCommand: agentBudget.runBudgetCommand,
    changeApprovalMode: approvals.changeApprovalMode, dispatch, isGenerating, lang,
    modelName: effectiveSelectedModel, modelOptions,
    modelConfigRevision: modelReadiness.configRevision,
    modelProviderId: effectiveSelectedModelProviderId, modelReadiness, navigate,
    onModelUnavailable: showModelUnavailable,
    onOpenModelPicker: () => setShowModelPicker(true),
    onSelectModel: setModelForActiveSession,
    setDesktopPetVisible, setInput, setShowContextUsage, showContextUsage,
    setSlashInlinePanel, setWorkbenchMessage, slashRegistry, stateRef, triggerSendFlow,
    workspacePath: selectedWorkspacePath,
  })
  const slashQuery = input.match(/^\/([^\s/]*)$/i)?.[1]
  const slashCommands = slashQuery === undefined ? [] : slashRegistry.listCommands({ query: slashQuery })
  const { handleKeyDown, handleSend, handleWorkbenchSend } = useChatSendActions({
    attachments, attachmentsRef, continueSameTaskAvailable, directoryApprovalOpen: directory.directoryApproval.open,
    dispatch, executeSlashEntry, handleContinueSameTask, input, inputRef, isGenerating, lang, modelReadiness,
    navigateInputHistory, setAttachments, setInput, setWorkbenchMessage, showAuthenticationRequired,
    showModelUnavailable, showPendingDirectoryGuidance, slashRegistry, state, stateRef, steerActiveTurn,
    t, toast, triggerSendFlow,
  })
  const { handleRetryModelFailure, handleResumeOrReplay, handleAnswerClarification } = useChatReplayActions({
    dispatch, handleDismissResume, handleResume, isGenerating, lang, modelReadiness,
    setShowModelPicker, showModelUnavailable, stateRef, triggerSendFlow,
  })
  useChatEscapePause({
    directoryApprovalOpen: directory.directoryApproval?.open, handlePause, inputRef, isGenerating,
    showContextPanel, showModelPicker, slashCommandsLength: slashCommands.length,
    slashInlinePanel, toolApprovalOpen: approvals.toolApproval?.open, triggerSendFlow,
  })
  const { handleExpandCompaction, handleFileChange } = useChatAttachmentActions({
    attachments, dispatch, preserveAttachmentsForSessionRef, setAttachments, setWorkbenchMessage, state, t,
  })
  const { handleManageModels, handlePermAllow, handlePermDeny } = useChatHeaderActions({ dispatch, navigate, state, t })
  const { forkingMessageId, handleForkMessage, handleOpenSessionBranch } = useChatSessionBranches(
    { activeSessionId, dispatch, isGenerating, navigate, stateRef, t, toast },
  )
  const {
    onOpenPlan, onClosePlan, planCardVisible,
  } = usePlanCardState({ activeSession, todos: sessionTodos })

  const { openPreview } = useChatOverlays({
    dispatch, isGenerating, messages, sessionId: activeSessionId || '',
    setWorkbenchOpen, setWorkbenchTab: workbench.openTool, onOpenArtifact: workbench.openArtifact,
    workspacePath: selectedWorkspacePath || activeSession?.workspacePath || '',
  })
  return <ReviewCommentsProvider state={state} workspace={selectedWorkspacePath}>
    <ChatSplitView
      agentBudget={agentBudget}
      activeSession={activeSession} activeSessionId={activeSessionId} approvalMode={approvals.approvalSettings?.mode || 'normal'}
      attachments={attachments} contextSystemPrompt={contextSystemPrompts[state.activeSessionId || '__draft__'] || ''}
      contextToolSpecs={contextToolSpecs} contextWindow={selectedContextWindow} desktopPetVisible={desktopPetVisible}
      contextWindowAuthoritative={selectedContextWindowAuthoritative} contextWindowEstimated={selectedContextWindowEstimated}
      contextWindowKnown={selectedContextWindowKnown} contextWindowSource={selectedContextWindowSource}
      selectedConfigRevision={selectedConfigRevision}
      directoryApproval={directory.directoryApproval} input={input} isGenerating={isGenerating} messages={messages} messageRouteHash={location.hash}
      planVisible={planCardVisible} onOpenPlan={onOpenPlan}
      sessionTodos={sessionTodos} onClosePlan={onClosePlan}
      modelOptions={modelOptions} modelReadiness={modelReadiness} onPause={handlePause} onApprovalModeChange={approvals.changeApprovalMode}
      onClearWorkspace={handleWorkspaceClear} onSelectWorkspace={handleWorkspaceSelect}
      onAuthorizeDirectoryRequest={handleAuthorizeDirectoryRequest} onRejectDirectoryRequest={handleRejectDirectoryRequest}
      onAnswerClarification={handleAnswerClarification} onSideEffectResolved={handleSideEffectResolved}
      recoveryOwnerScope={recoveryOwnerScope}
      projectHistory={!messages.length && selectedWorkspacePath && recoveryOwnerScope ? {
        sessions: state.sessions, activeSessionId, userId: state.user?.id, agentId: effectiveAgentId,
        ownerScope: recoveryOwnerScope, hasAttachments: Boolean(attachments.length),
        open: id => {
          if (streamResumeOwnerScope(stateRef.current) !== recoveryOwnerScope || input || attachments.length) return
          dispatch({ type: 'SWITCH_SESSION', payload: id })
        },
      } : null}
      onAuthorizeDirectory={directory.authorizeDirectory} onCloseDesktopPet={() => setDesktopPetVisible(false)}
      onCloseInlinePanel={() => setSlashInlinePanel(null)} onCloseModelPicker={() => setShowModelPicker(false)}
      onActivatePreviewTab={workbench.activate}
      onClosePreviewTab={workbench.close}
      onClosePreview={() => workbench.activeId && workbench.close(workbench.activeId)} onCloseWorkbench={() => setWorkbenchOpen(false)}
      onConsumeWorkbenchNavigation={workbench.consumeNavigation} workbenchScopeKey={workbench.scopeKey}
      onDirectoryReject={directory.cancelDirectoryApproval} onDismissResume={handleDismissResume}
      onExpandCompaction={handleExpandCompaction} onFileChange={handleFileChange}
      onGoalsChange={(todos) => persistSlashGoals(dispatch, stateRef.current.activeSessionId, todos, getSlashActionCopy(lang).goals[0])}
      onInlineContext={() => { setSlashInlinePanel(null); setShowContextUsage(true); setShowContextPanel(true) }}
      onInlineTasks={() => { setSlashInlinePanel(null); navigate('/tasks') }} onKeyDown={handleKeyDown}
      onManageMcp={() => { setSlashInlinePanel(null); navigate('/mcp') }} onManageModels={handleManageModels}
      onModelChange={setModelForActiveSession} onModelRetry={retryModels} onNavigatePermissions={() => navigate('/permissions')}
      onForkMessage={handleForkMessage} forkingMessageId={forkingMessageId}
      onRetryModelFailure={handleRetryModelFailure}
      onOpenArtifact={workbench.openArtifact}
      onOpenInPreview={(msg, preview) => workbench.openArtifact({ messageId: msg.id, content: msg.meta?.artifactSource || msg.content, preview })}
      onOpenModelPicker={() => setShowModelPicker(true)} onOpenSessionBranch={handleOpenSessionBranch} onPermAllow={handlePermAllow}
      onPermDeny={handlePermDeny}
      onPreviewMessage={setWorkbenchMessage}
      onResume={handleResumeOrReplay}
      onSend={handleSend} onSlashCommandSelect={executeSlashEntry}
      onSubmitFeedback={(value) => recordChatFeedback(value, stateRef.current.activeSessionId)}
      onToolApproval={onToolApproval} onVoiceClick={handleVoice} onWorkbenchSend={handleWorkbenchSend}
      onWorkbenchTabChange={workbench.openTool} onWorkbenchToggle={() => setWorkbenchOpen((open) => !open)}
      previewArtifact={workbench.activeArtifact} previewTabs={workbench.tabs} previewActiveId={workbench.activeId}
      resumeAvailable={resumeAvailable} continueSameTaskAvailable={continueSameTaskAvailable}
      handleContinueSameTask={handleContinueSameTask} manualRetryAvailable={manualRetryAvailable}
      runtimeSkillIds={runtimeSkills.filter((skill) => skill.runnable !== false).map((skill) => skill.id)}
      selectedModel={effectiveSelectedModel} selectedModelProviderId={effectiveSelectedModelProviderId}
      selectedWorkspacePath={selectedWorkspacePath} recentWorkspaces={recentWorkspaces}
      setAttachments={setAttachments} setInput={setInput}
      setShowContextPanel={setShowContextPanel} showContextPanel={showContextPanel} showContextUsage={showContextUsage}
      showModelPicker={showModelPicker} slashCommands={slashCommands} slashInlinePanel={slashInlinePanel}
      workspaceBusy={workspaceBusy} workspaceError={workspaceError}
      state={state} t={t} tasks={state.tasks} toolApproval={approvals.toolApproval} approvalNotice={approvals.approvalNotice} onDismissApprovalNotice={approvals.dismissApprovalNotice} voiceState={voiceState}
      workbenchMessage={workbenchMessage} workbenchOpen={workbenchOpen} workbenchTab={workbench.workbenchTab}
      previewOpen={workbenchOpen && workbench.workbenchTab === 'browser'} onOpenPreview={openPreview}
    />
  </ReviewCommentsProvider>
}
