import { Activity, useState } from 'react'
import { classifyDirectFile } from '../../../lib/directFilePreview.js'
import { canViewDirectFileSource } from '../../../lib/directFileSource.js'
import { ZOOMABLE_KINDS } from '../preview/previewZoomState.js'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { createPreviewTabState } from '../preview/previewTabs.js'
import { useReviewComments } from '../preview/reviewComments.js'
import RightPaneGrid from '../rightPanes/RightPaneGrid.jsx'
import RightPreviewPane from '../RightPreviewPane.jsx'
import RightWorkbench from '../RightWorkbench.jsx'

// Readers with their own controls (including PDF and workbooks) can use
// the tab strip for file actions and give the whole pane to the document.
function headerFileFor(tab) {
  const file = tab?.artifact?.directFile
  if (!file || canViewDirectFileSource(file) || ZOOMABLE_KINDS.has(classifyDirectFile(file))) return null
  return file
}

/** One right-side workbench, one resource tab strip and one visible content area.
 * Activity retains opened readers and their view state without background
 * effects; hiding the region is different from closing its resources. */
export default function ChatRightPanels({
  onInsertText,
  workbenchOpen,
  sessionId,
  ownerScope,
  todos,
  messages,
  attachments,
  workbenchTab,
  onWorkbenchTabChange,
  selectedWorkspacePath,
  onCloseWorkbench,
  onOpenArtifact,
  onWorkbenchSend,
  isGenerating,
  workbenchMessage,
  previewArtifact,
  previewTabs,
  previewActiveId,
  onActivatePreviewTab,
  onClosePreviewTab,
  onConsumeWorkbenchNavigation,
  workbenchScopeKey,
  onClosePreview,
  onPreviewMessage,
}) {
  const { t } = useT()
  const [expanded, setExpanded] = useState(false)
  const legacy = !workbenchScopeKey
  const review = useReviewComments()
  // The scoped workspace reader is intentionally passive. A generated file
  // can still be reviewed through the session-scoped comment composer, but
  // an arbitrary workspace-file link does not become a job artifact.
  const canReviewFile = tab => Boolean(review && tab?.artifact?.directFile
    && !tab.artifact.directFile.workspaceFile)
  const fileActionsFor = tab => legacy || canReviewFile(tab) ? null : headerFileFor(tab)
  const canRevise = tab => legacy || !tab.artifact.directFile || canReviewFile(tab)
  const tabs = previewTabs?.length ? previewTabs : legacy ? createPreviewTabState(previewArtifact).tabs : []
  const active = tabs.find(tab => tab.id === previewActiveId) || tabs.at(-1)
  const visible = workbenchOpen || (legacy && Boolean(previewArtifact))
  const activeTab = active?.kind === 'tool' ? active.tool : active ? 'artifact' : workbenchTab || 'entry'
  const scope = workbenchScopeKey || JSON.stringify([ownerScope, sessionId, selectedWorkspacePath])
  const hide = () => { setExpanded(false); onCloseWorkbench?.(); if (legacy && !workbenchOpen) onClosePreview?.() }

  return (
    <Activity mode={visible ? 'visible' : 'hidden'}>
      <RightPaneGrid t={t} expanded={expanded} onClose={hide}
        top={(
          <RightWorkbench key={scope} embedded
            sessionId={sessionId} ownerScope={ownerScope}
            todos={todos} messages={messages} attachments={attachments}
            activeTab={activeTab} resourceTabs={tabs} activeResource={active}
            headerFile={fileActionsFor(active)}
            onActivateResource={onActivatePreviewTab} onCloseResource={onClosePreviewTab}
            onConsumeNavigation={onConsumeWorkbenchNavigation}
            onExpandRegion={() => setExpanded(value => !value)} regionExpanded={expanded}
            onTabChange={onWorkbenchTabChange} onClose={hide} onInsertText={onInsertText}
            onOpenArtifact={onOpenArtifact} onSendMessage={onWorkbenchSend}
            selectedWorkspacePath={selectedWorkspacePath}
            isGenerating={isGenerating} statusMessage={workbenchMessage}
            fileContents={tabs.filter(tab => tab.kind !== 'tool' && tab.artifact).map(tab => (
              <Activity key={tab.id} mode={active?.id === tab.id ? 'visible' : 'hidden'}>
                <div data-workspace-resource-active={active?.id === tab.id ? 'true' : 'false'} className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <RightPreviewPane embedded unified artifact={tab.artifact}
                    onClose={() => onClosePreviewTab?.(tab.id)} onMessage={onPreviewMessage}
                    fileActionsInHeader={Boolean(fileActionsFor(tab))}
                    onSendRevision={canRevise(tab) ? onWorkbenchSend : null}
                    onInsertRevision={canRevise(tab) ? onInsertText : null}
                    isGenerating={isGenerating}
                  />
                </div>
              </Activity>
            ))}
          />
        )}
      />
    </Activity>
  )
}
