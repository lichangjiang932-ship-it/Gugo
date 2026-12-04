import ChatMessages from '../ChatMessages'
import SessionTraceView from '../SessionTraceView.jsx'
import SessionStatsView from '../SessionStatsView.jsx'

export default function ChatPrimaryView({
  activeSession,
  activeSessionId,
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
  selectedWorkspacePath,
  t,
  todos,
  viewTab,
  workbenchMessage,
}) {
  if (viewTab === 'trace') {
    return <SessionTraceView messages={messages} sessionTitle={activeSession?.title || ''} t={t} />
  }
  if (viewTab === 'stats') {
    return <SessionStatsView messages={messages} sessionId={activeSessionId || ''} t={t} />
  }
  return (
    <ChatMessages
      key={JSON.stringify([recoveryOwnerScope, activeSessionId || '__draft__'])}
      sessionId={activeSessionId}
      recoveryOwnerScope={recoveryOwnerScope}
      todos={todos}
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
  )
}
