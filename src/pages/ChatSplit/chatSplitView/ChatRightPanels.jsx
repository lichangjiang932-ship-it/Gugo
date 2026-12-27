import { useEffect, useState } from 'react'
import { useToast } from '../../../components/Toast.jsx'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { savePreviewScreenshot } from '../../../lib/previewScreenshot.js'
import { useUiContributions } from '../../../plugins/uiContributionRegistry.js'
import { previewDrawsInApp } from '../preview/previewDrawsInApp.js'
import DockHost from '../dock/DockHost.jsx'
import { closeDock, readDockState, subscribeDock } from '../dock/dockStore.js'
import RightPaneGrid from '../rightPanes/RightPaneGrid.jsx'
import RightPreviewPane from '../RightPreviewPane.jsx'
import RightWorkbench from '../RightWorkbench.jsx'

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
  onClosePreview,
  onPreviewMessage,
}) {
  const { t } = useT()
  const toast = useToast()
  const contributedTabs = useUiContributions('workbench-tab')
  const inAppPreview = previewArtifact?.directFile
    ? previewDrawsInApp(previewArtifact.directFile)
    : false
  // The review takes the region over rather than sitting in a pane: it is a
  // full-height reader with a file tree of its own down one side, and a quarter
  // of the region would leave it arguing with the panes around it.
  const [dockState, setDockState] = useState(readDockState)
  useEffect(() => {
    // `subscribeDock` hands back its own unsubscribe. Dropping it left the
    // module's listener set holding this component after it unmounted, so every
    // later dock change called setState on a dead tree. The subscription is
    // deferred a tick so the first paint does not wait on it, which means the
    // cleanup has to cover both cases: still pending, or already live.
    let unsubscribe = null
    const timer = setTimeout(() => { unsubscribe = subscribeDock(setDockState) }, 0)
    return () => {
      clearTimeout(timer)
      unsubscribe?.()
    }
  }, [])

  const takeScreenshot = () => {
    void savePreviewScreenshot().then((result) => {
      if (result.ok) toast.success(t('workbench.previewScreenshotSaved', { width: result.width, height: result.height }))
      else toast.error(t('workbench.previewScreenshotFailed'))
    })
  }

  const showWorkbench = workbenchOpen

  return (
    <RightPaneGrid
      t={t}
      onClose={() => { onCloseWorkbench?.(); onClosePreview?.(); closeDock() }}
      top={showWorkbench ? (
        <RightWorkbench
          embedded
          sessionId={sessionId} ownerScope={ownerScope}
          todos={todos}
          messages={messages}
          attachments={attachments}
          activeTab={workbenchTab}
          onTabChange={onWorkbenchTabChange}
          onClose={onCloseWorkbench}
          onInsertText={onInsertText}
          onOpenArtifact={onOpenArtifact}
          onSendMessage={onWorkbenchSend}
          selectedWorkspacePath={selectedWorkspacePath}
          isGenerating={isGenerating}
          statusMessage={workbenchMessage}
        />
      ) : null}
      bottoms={[
        dockState.panel === 'diff' ? {
          key: 'middle',
          node: <DockHost embedded onSendMessage={onWorkbenchSend} t={t} workspacePath={selectedWorkspacePath} />,
        } : null,
        previewArtifact ? {
          key: 'right',
          node: (
            <RightPreviewPane
          key={JSON.stringify([ownerScope, sessionId, selectedWorkspacePath])}
          embedded
          artifact={previewArtifact}
          previewTabs={previewTabs}
          activePreviewId={previewActiveId}
          onActivateTab={onActivatePreviewTab}
          onCloseTab={onClosePreviewTab}
          onClose={onClosePreview}
          onMessage={onPreviewMessage}
          onSendRevision={onWorkbenchSend}
          onInsertRevision={onInsertText}
          isGenerating={isGenerating}
          residentToolbar={{
            activeTab: workbenchTab,
            // This bar sits inside the preview, so its ✕ closes the preview. It
            // was wired to the tool panel's switch, which left the page the
            // reader was looking at exactly where it was and made the mark look
            // like it did nothing at all.
            closeLabelKey: 'chatPreview.close',
            contributedTabs,
            inAppPreview,
            onClose: onClosePreview,
            onScreenshot: takeScreenshot,
            onTabChange: onWorkbenchTabChange,
            workspacePath: selectedWorkspacePath,
          }}
        />
          ),
        } : null,
      ]}
    />
  )
}
