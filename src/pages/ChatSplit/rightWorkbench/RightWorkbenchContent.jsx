import { Activity } from 'react'
import {
  Play,
  Trash2,
} from 'lucide-react'
import { UiContributionRenderer } from '../../../plugins/uiContributionRegistry.js'
import PreviewAnnotationBar from '../preview/PreviewAnnotationBar.jsx'
import EmbeddedBrowser from '../../../components/EmbeddedBrowser.jsx'
import { createTerminalTranscript } from '../../../lib/terminalTranscript.js'
import { isDesktopTerminalAvailable } from '../../../lib/desktopTerminalClient.js'
import PtyTerminalPanel from './PtyTerminalPanel.jsx'
import WorkbenchEntry from './WorkbenchEntry.jsx'
import WorkbenchFiles from './WorkbenchFiles.jsx'
import DiffReviewPanel from './diffReview/DiffReviewPanel.jsx'

// Labels are used rather than colour alone to tell the streams apart: the console
// is a dark surface in every theme, so a themed colour token would be unreadable in
// at least one of them.
const STREAM_LABEL_KEYS = Object.freeze({
  stderr: 'workbench.terminalStderr',
  error: 'workbench.terminalError',
})

function TerminalPanel({ command, cwd, runCommand, setCommand, setCwd, setTerminalTranscript, t, terminalBusy, terminalTranscript }) {
  const entries = Array.isArray(terminalTranscript?.entries) ? terminalTranscript.entries : []
  const dropped = Number(terminalTranscript?.dropped) || 0
  return (
    <section className="workbench-terminal-surface flex min-h-0 flex-1 flex-col bg-ink text-paper">
      <div className="flex items-center gap-2 border-b border-paper/10 p-2"><input value={cwd} onChange={(event) => setCwd(event.target.value)} aria-label={t('workbench.cwd')} className="h-8 min-w-0 flex-1 rounded border border-paper/10 bg-paper/10 px-2 font-mono text-xs outline-none focus:border-focus" /><button type="button" onClick={() => setTerminalTranscript(createTerminalTranscript())} aria-label={t('workbench.clearTerminal')} title={t('workbench.clearTerminal')} className="flex h-8 w-8 items-center justify-center rounded text-paper/65 hover:bg-paper/10 hover:text-paper"><Trash2 className="h-3.5 w-3.5" /></button></div>
      <p data-testid="workbench-terminal-mode" className="border-b border-paper/10 px-3 py-1.5 text-xs text-paper/55">
        {t('workbench.terminalWebHint')}
      </p>
      <div className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs leading-5" data-testid="workbench-terminal-transcript">
        {entries.length === 0 && <p className="text-paper/60">{t('workbench.terminalHint')}</p>}
        {dropped > 0 && (
          <p data-testid="workbench-terminal-elided" className="mb-1 text-paper/60">
            {t('workbench.terminalElided', { count: dropped })}
          </p>
        )}
        {entries.map((entry) => (
          <pre key={entry.id} data-testid="workbench-terminal-entry" data-stream={entry.stream} className={entry.stream === 'command' ? 'text-paper/70' : 'text-paper'}>
            {entry.stream === 'command'
              ? `${t('workbench.terminalPrompt')} ${entry.text}`
              : `${STREAM_LABEL_KEYS[entry.stream] ? `${t(STREAM_LABEL_KEYS[entry.stream])} ` : ''}${entry.text}`}
          </pre>
        ))}
        {terminalBusy && <p className="text-paper/60">{t('workbench.terminalRunning')}</p>}
      </div>
      <form onSubmit={runCommand} className="flex gap-2 border-t border-white/10 p-2"><input value={command} onChange={(event) => setCommand(event.target.value)} placeholder={t('workbench.command')} className="h-9 min-w-0 flex-1 rounded border border-white/10 bg-black/30 px-2 font-mono text-xs outline-none focus:border-focus" /><button disabled={terminalBusy || !command.trim()} aria-label={t('workbench.run')} className="flex h-9 w-9 items-center justify-center rounded bg-accent disabled:opacity-50"><Play className="h-3.5 w-3.5" /></button></form>
    </section>
  )
}

export default function RightWorkbenchContent(props) {
  const {
    activeTab,
    artifacts,
    attachments,
    contributedTabs,
    isGenerating,
    messages,
    onOpenArtifact,
    onSendMessage,
    onTabChange,
    onExpandToggle,
    panelExpanded = false,
    t,
    workspacePath,
    resourceTabs,
    onActivateResource,
    onCloseResource,
    onConsumeNavigation,
    fileContents,
  } = props
  const hasTool = tool => activeTab === tool || resourceTabs?.some(tab => tab.kind === 'tool' && tab.tool === tool)
  const browserTab = resourceTabs?.find(tab => tab.kind === 'tool' && tab.tool === 'browser')
  const diffTab = resourceTabs?.find(tab => tab.kind === 'tool' && tab.tool === 'diff')

  return (
    <>
      {activeTab === 'entry' && <WorkbenchEntry contributedTabs={contributedTabs} onTabChange={onTabChange}
        onOpenArtifact={onOpenArtifact} onActivateResource={onActivateResource} workspacePath={workspacePath}
        resourceTabs={resourceTabs} artifacts={artifacts} t={t} />}

      {hasTool('diff') && <Activity mode={activeTab === 'diff' ? 'visible' : 'hidden'}>
        <DiffReviewPanel
          key={`${props.sessionId || ''}:${workspacePath || ''}`}
          initialTargetMode={diffTab?.mode || 'session'}
          managedTargetRequests={Boolean(resourceTabs)}
          targetRequest={diffTab?.navigation}
          onTargetRequestHandled={(request, accepted) => onConsumeNavigation?.(diffTab?.id, request, accepted)}
          onClose={() => diffTab ? onCloseResource?.(diffTab.id) : onTabChange?.('entry')}
          onExpandToggle={onExpandToggle}
          onSendMessage={onSendMessage}
          panelExpanded={panelExpanded}
          t={t}
          workspacePath={props.workspacePath || ''}
        />
      </Activity>}
      {hasTool('files') && <Activity mode={activeTab === 'files' ? 'visible' : 'hidden'}>
        <WorkbenchFiles artifacts={artifacts} onOpenArtifact={onOpenArtifact} sessionId={props.sessionId} t={t} workspacePath={workspacePath} />
      </Activity>}
      {hasTool('browser') && <Activity mode={activeTab === 'browser' ? 'visible' : 'hidden'}>
        <section className="flex min-h-0 flex-1 flex-col">
          <EmbeddedBrowser active={activeTab === 'browser'} ownerScope={props.ownerScope} t={t}
            navigationRequest={browserTab?.navigation}
            onNavigationHandled={request => onConsumeNavigation?.(browserTab?.id, request)}
            annotation={props.annotation && (
            <PreviewAnnotationBar
              {...props.annotation}
              t={t}
              onSendRevision={onSendMessage}
              onInsertRevision={props.onInsertText}
              isGenerating={isGenerating}
            />
          )} />
        </section>
      </Activity>}
      {fileContents}
      {/* The desktop app gets a real shell; the web build keeps the command console.
          The shell panel is mounted as soon as the workbench exists but starts only
          when the tab is opened, and it stays mounted afterwards so switching tabs
          does not kill a running command. */}
      {isDesktopTerminalAvailable() ? (
        <PtyTerminalPanel active={activeTab === 'terminal'} cwd={workspacePath} t={t}
          scopeKey={props.ownerScope ? JSON.stringify([props.ownerScope, props.sessionId || '', workspacePath || '']) : ''} />
      ) : (
        activeTab === 'terminal' && <TerminalPanel {...props} />
      )}
      {contributedTabs.map((contribution) => activeTab === contribution.tabId && (
        <UiContributionRenderer
          key={contribution.key}
          contribution={contribution}
          context={{
            artifacts,
            attachments,
            isGenerating,
            messages,
            onOpenArtifact,
            onSendMessage,
            t,
          }}
          fallback={<div role="alert" className="p-4 text-sm text-danger">{t('errors.unknown')}</div>}
        />
      ))}
    </>
  )
}
