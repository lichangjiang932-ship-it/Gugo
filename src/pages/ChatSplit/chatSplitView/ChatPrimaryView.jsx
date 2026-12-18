import { Activity } from 'react'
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
  onOpenArtifact,
  onOpenInPreview,
  onPromptSelect,
  welcomeDraft,
  projectHistory,
  revealMessage,
  draftVersion,
  onRejectDirectoryRequest,
  onRetryModelFailure,
  onSideEffectResolved,
  recoveryOwnerScope,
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
          revealMessage={revealMessage}
          projectHistory={projectHistory} welcomeDraft={welcomeDraft} draftVersion={draftVersion}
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
          activeAgentId={activeSession?.agentId}
          messages={messages}
          sessionId={activeSessionId || ''}
          recoveryOwnerScope={recoveryOwnerScope}
          t={t}
        />
      )}
    </>
  )
}
