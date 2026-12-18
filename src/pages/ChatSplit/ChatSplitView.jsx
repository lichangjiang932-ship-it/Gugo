import { Activity, useRef, useState } from 'react'
import AppLayout from '../../components/AppLayout.jsx'
import DirectoryApprovalModal from '../../components/DirectoryApprovalModal.jsx'
import ToolApprovalCard from '../../components/ToolApprovalCard.jsx'
import ApprovalDecisionNotice from '../../components/ApprovalDecisionNotice.jsx'
import PermissionRequestCard from './chatMessages/PermissionRequestCard.jsx'
import ChatComposer from './ChatComposer'
import { chatSendScope } from './chatSendScope.js'
import ChatPrimaryView from './chatSplitView/ChatPrimaryView.jsx'
import ChatDesktopPetHost from './chatSplitView/ChatDesktopPetHost.jsx'
import PlanCard from './chatSplitView/PlanCard.jsx'
import ChatRightPanels from './chatSplitView/ChatRightPanels.jsx'
import { revealTurnInConversation } from '../../lib/chatMessageSignals.js'
import ChatSessionHeaderBar from './chatSplitView/ChatSessionHeaderBar.jsx'
import SlashInlinePanelHost from './SlashInlinePanelHost.jsx'
import ChatNoticeDocks from './chatSplitView/ChatNoticeDocks.jsx'
import useChatContextUsage from './useChatContextUsage.js'
import useTurnCompletionAlert from './useTurnCompletionAlert.js'

export { ChatRightPanels }

export function ChatApprovalDock({ approvalNotice, onDismissApprovalNotice, permRequest, toolApproval,
  onPermAllow, onPermDeny, onNavigatePermissions, onToolApproval, t }) {
  const confirmedAllow = approvalNotice?.state === 'resolved' && ['approved', 'edited'].includes(approvalNotice.outcome)
  const visibleNotice = confirmedAllow ? null : approvalNotice
  if (!permRequest && !toolApproval.open && !visibleNotice) return null

  return (
    <div className="chat-notice-dock mx-auto flex w-full min-w-0 max-w-[780px] flex-col gap-2 px-4 pb-2 sm:px-6" data-testid="chat-approval-dock">
      <ApprovalDecisionNotice notice={visibleNotice} onDismiss={onDismissApprovalNotice} />
      <PermissionRequestCard request={permRequest} onAllow={onPermAllow} onDeny={onPermDeny} onNavigate={onNavigatePermissions} t={t} />
      <ToolApprovalCard open={toolApproval.open} request={toolApproval.request} busy={toolApproval.busy} onDecide={onToolApproval} />
    </div>
  )
}

export default function ChatSplitView({
  activeSession,
  activeSessionId,
  agentBudget,
  recoveryOwnerScope,
  projectHistory,
  onSideEffectResolved,
  approvalMode,
  attachments,
  contextSystemPrompt,
  contextToolSpecs,
  contextWindow,
  contextWindowAuthoritative,
  contextWindowEstimated = false,
  contextWindowKnown = null,
  contextWindowSource = '',
  selectedConfigRevision = null,
  sessionTodos = null,
  desktopPetVisible,
  directoryApproval,
  input,
  isGenerating,
  messages, messageRouteHash, modelReadiness,
  modelOptions,
  onPause,
  onApprovalModeChange,
  onClearWorkspace, onAuthorizeDirectoryRequest,
  onRejectDirectoryRequest,
  onAnswerClarification,
  onAuthorizeDirectory,
  onCloseDesktopPet, onCloseInlinePanel,
  onCloseModelPicker,
  onClosePreview, onCloseWorkbench,
  onDirectoryReject,
  onDismissResume, onForkMessage,
  forkingMessageId,
  onExpandCompaction, onFileChange,
  onGoalsChange,
  onInlineContext, onInlineTasks, onKeyDown,
  onManageMcp, onManageModels,
  onModelChange,
  onModelRetry,
  onNavigatePermissions,
  onOpenArtifact, onOpenInPreview,
  onOpenModelPicker,
  onPermAllow,
  onPermDeny,
  onPreviewMessage,
  onRetryModelFailure,
  onSelectWorkspace,
  onResume,
  onSend,
  onSubmitFeedback,
  onSlashCommandSelect,
  onToolApproval,
  onWorkbenchSend,
  onWorkbenchTabChange,
  onWorkbenchToggle,
  manualRetryAvailable, resumeAvailable,
  continueSameTaskAvailable, handleContinueSameTask,
  runtimeSkillIds,
  selectedModel,
  selectedModelProviderId,
  selectedWorkspacePath,
  setAttachments,
  setInput,
  setShowContextPanel,
  showContextPanel,
  showModelPicker,
  slashCommands,
  slashInlinePanel,
  state,
  t,
  tasks,
  toolApproval, approvalNotice = null, onDismissApprovalNotice,
  workbenchMessage,
  workbenchOpen,
  planArtifacts = [],
  planVisible,
  onClosePlan, onOpenPlan,
  previewOpen = false,
  onOpenPreview,
  workbenchTab,
  previewArtifact,
  previewTabs,
  previewActiveId,
  onActivatePreviewTab,
  onClosePreviewTab,
  recentWorkspaces,
  workspaceBusy,
  workspaceError,
}) {
  const contextUsage = useChatContextUsage({
    messages, contextToolSpecs, contextSystemPrompt, contextWindow, contextWindowAuthoritative,
    contextWindowEstimated, contextWindowKnown, contextWindowSource,
    recoveryOwnerScope, activeSessionId, input, attachments, selectedModel, selectedModelProviderId, selectedConfigRevision,
  })
  const [viewTabState, setViewTabState] = useState({ sessionKey: '', tab: 'chat' })
  const revealMessage = useRef(null)
  const sessionTabKey = `${recoveryOwnerScope || ''}:${activeSessionId || '__draft__'}`
  const viewTab = viewTabState.sessionKey === sessionTabKey ? viewTabState.tab : 'chat'
  const setViewTab = (nextTab) => setViewTabState({ sessionKey: sessionTabKey, tab: nextTab })
  const toggleContextPanel = () => setShowContextPanel((current) => !current)
  const hasWorkspace = Boolean(selectedWorkspacePath || activeSession?.workspacePath)
  const todos = Array.isArray(sessionTodos) ? sessionTodos : (activeSession?.todos || [])
  useTurnCompletionAlert({ isGenerating, sessionTitle: activeSession?.title || '' })

  return (
    <AppLayout className="flex h-screen min-w-0 overflow-hidden bg-paper" mainAs="main" mainClassName="relative flex min-w-0 flex-1 overflow-hidden" mainProps={{ 'data-chat-main-area': true }}>
      <div className="chat-main-pane relative flex min-w-0 flex-[1_1_640px] flex-col overflow-hidden">
        <ChatSessionHeaderBar
          transcript={{ messages, sessionId: activeSessionId, ownerScope: recoveryOwnerScope,
            onOpenArtifact, onReveal: index => revealMessage.current?.(index) }}
          activeSession={activeSession} hasMessages={messages.length > 0} hasWorkspace={hasWorkspace} workspacePath={selectedWorkspacePath || activeSession?.workspacePath || ''}
          onClosePlan={onClosePlan} onOpenPlan={onOpenPlan}
          onOpenPreview={onOpenPreview} onWorkbenchToggle={onWorkbenchToggle}
          planVisible={planVisible} previewOpen={previewOpen}
          t={t} todos={todos}
          viewTab={viewTab} onViewTabChange={setViewTab}
          workbenchOpen={workbenchOpen}
        />
        <ChatPrimaryView
          revealMessage={revealMessage}
          activeSession={activeSession} activeSessionId={activeSessionId}
          forkingMessageId={forkingMessageId}
          isGenerating={isGenerating} messageRouteHash={messageRouteHash} messages={messages}
          modelReadinessKind={modelReadiness?.kind || ''} onAnswerClarification={onAnswerClarification}
          onAuthorizeDirectoryRequest={onAuthorizeDirectoryRequest} onExpandCompaction={onExpandCompaction}
          onForkMessage={onForkMessage} onManageModels={onManageModels}
          onOpenArtifact={onOpenArtifact} onOpenInPreview={onOpenInPreview} onConfigureModel={onOpenModelPicker}
          onRejectDirectoryRequest={onRejectDirectoryRequest} onRetryModelFailure={onRetryModelFailure}
          onSideEffectResolved={onSideEffectResolved} recoveryOwnerScope={recoveryOwnerScope}
          selectedWorkspacePath={selectedWorkspacePath} onPromptSelect={setInput} t={t}
          projectHistory={projectHistory} welcomeDraft={messages.length ? '' : input} draftVersion={state.newDraftVersion}
          viewTab={viewTab} workbenchMessage={workbenchMessage}
        />
        <SlashInlinePanelHost
          panel={slashInlinePanel}
          onClose={onCloseInlinePanel}
          statusProps={{
            session: activeSession,
            messages,
            tasks,
            model: selectedModel,
            contextWindow,
            contextWindowEstimated,
            contextWindowKnown,
            contextWindowSource,
            toolSpecs: contextToolSpecs,
            systemPrompt: contextSystemPrompt,
            approvalMode,
            onOpenTasks: onInlineTasks, onOpenContext: onInlineContext,
          }}
          todos={todos}
          sessionId={activeSessionId || ''}
          onGoalsChange={onGoalsChange}
          onSubmitFeedback={onSubmitFeedback} onManageMcp={onManageMcp}
        />
        {directoryApproval.open && (
          <DirectoryApprovalModal
            key={directoryApproval.requestId || directoryApproval.request?.suggestGrantPath || directoryApproval.request?.path || 'request'}
            open={directoryApproval.open} request={directoryApproval.request} busy={directoryApproval.busy}
            error={directoryApproval.error} onAuthorize={onAuthorizeDirectory} onReject={onDirectoryReject}
          />
        )}
        <ChatApprovalDock approvalNotice={approvalNotice} onDismissApprovalNotice={onDismissApprovalNotice}
          permRequest={state.permRequest} onPermAllow={onPermAllow} onPermDeny={onPermDeny}
          onNavigatePermissions={onNavigatePermissions} toolApproval={toolApproval} onToolApproval={onToolApproval} t={t} />
        <ChatNoticeDocks
          continueSameTaskAvailable={continueSameTaskAvailable}
          handleContinueSameTask={handleContinueSameTask}
          isGenerating={isGenerating}
          manualRetryAvailable={manualRetryAvailable}
          onDismissResume={onDismissResume}
          onResume={onResume}
          resumeAvailable={resumeAvailable}
          t={t}
        />
        <Activity mode={viewTab === 'chat' ? 'visible' : 'hidden'}>
          {(agentBudget?.summary || agentBudget?.detail) && (
            <div className="mx-auto w-full min-w-0 max-w-[780px] shrink-0 px-4 py-1 text-xs text-ink-soft sm:px-6">
              {agentBudget.summary && (
                <div className="overflow-x-auto whitespace-pre font-mono" title={agentBudget.summary}>{agentBudget.summary}</div>
              )}
              {agentBudget.detail && (
                <div className="flex items-start gap-2 py-1">
                  <span role="status" className="min-w-0 flex-1 break-words">{agentBudget.detail}</span>
                  <button type="button" onClick={agentBudget.dismiss} aria-label={t('common.close')}>×</button>
                </div>
              )}
            </div>
          )}
          <ChatComposer
            sendScope={chatSendScope(state)}
            input={input}
            setInput={setInput}
            onSend={onSend}
            attachments={attachments}
            setAttachments={setAttachments}
            contextPanelOpen={showContextPanel}
            contextUsage={contextUsage}
            modelPickerOpen={showModelPicker}
            effortPicker={agentBudget?.effortPicker}
            modelOptions={modelOptions}
            modelReadiness={modelReadiness}
            selectedModel={selectedModel}
            selectedModelProviderId={selectedModelProviderId}
            isGenerating={isGenerating}
            directoryApprovalOpen={!!directoryApproval?.open}
            toolApprovalOpen={!!toolApproval?.open}
            onPause={onPause}
            onFileChange={onFileChange}
            onToggleContext={toggleContextPanel}
            onOpenModelPicker={onOpenModelPicker}
            onCloseModelPicker={onCloseModelPicker}
            onModelChange={onModelChange}
            onModelRetry={onModelRetry}
            onManageModels={onManageModels}
            onOpenAttachment={onOpenArtifact}
            approvalMode={approvalMode}
            onApprovalModeChange={onApprovalModeChange}
            handleKeyDown={onKeyDown}
            skillIds={runtimeSkillIds}
            slashCommands={slashCommands}
            onSlashCommandSelect={onSlashCommandSelect}
            onClearWorkspace={onClearWorkspace}
            onSelectWorkspace={onSelectWorkspace}
            recentWorkspaces={recentWorkspaces}
            selectedWorkspacePath={selectedWorkspacePath}
            showWorkspacePicker={messages.length === 0}
            workspaceBusy={workspaceBusy}
            workspaceError={workspaceError}
            sessions={state?.sessions || []}
            activeSessionId={activeSessionId}
            messages={messages}
          />
        </Activity>

        {/* The task list floats at the top-right of the conversation, inside this
            column rather than over the whole window: the region opens and closes
            beside it constantly, and a card pinned to the window would slide out
            from under the reader's eye every time the panel arrived or left. Here
            it stays against the text it belongs to and moves with it. */}
        {planVisible && (
          <PlanCard
            artifacts={planArtifacts}
            onClose={onClosePlan}
            onOpenArtifact={onOpenArtifact}
            onRevealTurn={revealTurnInConversation}
            sessionId={activeSessionId}
            t={t}
            todos={todos}
          />
        )}
      </div>

      <ChatRightPanels
        ownerScope={recoveryOwnerScope}
        onInsertText={(text) => setInput((current) => (current ? `${current} ${text}` : text))}
        workbenchOpen={workbenchOpen}
        sessionId={activeSessionId}
        todos={todos}
        messages={messages}
        attachments={attachments}
        workbenchTab={workbenchTab}
        onWorkbenchTabChange={onWorkbenchTabChange}
        onCloseWorkbench={onCloseWorkbench}
        onOpenArtifact={onOpenArtifact}
        onWorkbenchSend={onWorkbenchSend}
        isGenerating={isGenerating}
        workbenchMessage={workbenchMessage}
        previewArtifact={previewArtifact}
        previewTabs={previewTabs}
        previewActiveId={previewActiveId}
        onActivatePreviewTab={onActivatePreviewTab}
        onClosePreviewTab={onClosePreviewTab}
        onClosePreview={onClosePreview}
        onPreviewMessage={onPreviewMessage}
        selectedWorkspacePath={selectedWorkspacePath}
      />

      <ChatDesktopPetHost activeSessionId={state.activeSessionId} animationsEnabled={state.animationsEnabled !== false}
        directoryApproval={directoryApproval} isGenerating={isGenerating} messages={messages} onClose={onCloseDesktopPet}
        permRequest={state.permRequest} tasks={tasks} toolApproval={toolApproval} visible={desktopPetVisible} />
    </AppLayout>
  )
}
