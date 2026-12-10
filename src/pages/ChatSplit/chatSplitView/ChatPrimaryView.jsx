import { Activity } from 'react'
import ChatMessages from '../ChatMessages'
import SessionTraceView from '../SessionTraceView.jsx'
import SessionStatsView from '../SessionStatsView.jsx'

export default function ChatPrimaryView({
  activeSession,
  activeSessionId,
  contextUsage = null,
  forkingMessageId,
  isGenerating,
  messageRouteHash,
  messages,
  modelReadinessKind = '',
  onAnswerClarification,
  onAuthorizeDirectoryRequest,
  onConfigureModel,
  onExpandCompaction,
  onForkMessage,
  onManageModels,
  onModelRequestResumed,
  onOpenArtifact,
  onOpenInPreview,
  onPromptSelect,
  onRejectDirectoryRequest,
  onRetryModelFailure,
  onSideEffectResolved,
  recoveryOwnerScope,
  selectedModel = '',
  selectedWorkspacePath,
  t,
  viewTab = 'chat',
  workbenchMessage,
}) {
  const scope = JSON.stringify([recoveryOwnerScope, activeSessionId || '__draft__'])
  return (
    <>
      {/* Keep the active session's transcript ready without running hidden effects. */}
      <Activity key={scope} mode={viewTab === 'chat' ? 'visible' : 'hidden'}>
        <ChatMessages
          sessionId={activeSessionId}
          recoveryOwnerScope={recoveryOwnerScope}
          workspacePath={selectedWorkspacePath || activeSession?.workspacePath || ''}
          onSideEffectResolved={onSideEffectResolved}
          onModelRequestResumed={onModelRequestResumed}
          messages={messages}
          routeHash={messageRouteHash}
          workbenchMessage={workbenchMessage}
          isGenerating={isGenerating}
          onForkMessage={onForkMessage}
          forkingMessageId={forkingMessageId}
          onAuthorizeDirectoryRequest={onAuthorizeDirectoryRequest}
          onRejectDirectoryRequest={onRejectDirectoryRequest}
          onAnswerClarification={onAnswerClarification}
          onManageModels={onManageModels}
          onRetryModelFailure={onRetryModelFailure}
          onPromptSelect={onPromptSelect}
          modelReadinessKind={modelReadinessKind}
          onConfigureModel={onConfigureModel}
          onOpenArtifact={onOpenArtifact}
          onOpenInPreview={onOpenInPreview}
          onExpandCompaction={onExpandCompaction}
        />
      </Activity>
      {viewTab === 'trace' && <SessionTraceView messages={messages} sessionTitle={activeSession?.title || ''} t={t} />}
      {viewTab === 'stats' && (
        <SessionStatsView
          messages={messages}
          sessionId={activeSessionId || ''}
          recoveryOwnerScope={recoveryOwnerScope}
          contextUsage={contextUsage}
          selectedModel={selectedModel}
          t={t}
        />
      )}
    </>
  )
}
