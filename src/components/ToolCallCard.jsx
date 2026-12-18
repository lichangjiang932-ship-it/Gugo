import { memo, useEffect, useId, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, FilePenLine, FileText, Search, Terminal, Wrench } from 'lucide-react'
import { findToolCallArtifacts } from '../lib/toolCallArtifacts.js'
import { parseToolArgs, summarizeToolArgs, toolCallLabel } from '../lib/toolCallPresentation.js'
import {
  extractEditDiffView,
  extractReadableFileResult,
  extractVisualInspectionView,
  extractWriteContentView,
} from '../lib/toolDetailFormatter.js'
import { callResult } from '../lib/toolCallMutationEvidence.js'
import { toolCallChangeStats } from '../lib/localFileReferences.js'
import { STEP_KIND, stepKindForTool, stepUsesVerbLabel } from '../lib/toolStepKinds.js'
import { APPROVAL_TOOL_STATE, approvalToolReasonKey, approvalToolStatusKey, effectiveApprovalState } from '../lib/approvalToolState.js'
import { toolFailureFacts, toolFailureSummary } from '../lib/toolFailurePresentation.js'
import { redactSensitiveText } from '../../shared/sensitiveText.js'
import { copyTextToClipboard } from '../lib/clipboard.js'
import { withDownloadToken } from '../lib/jobClient.js'
import { useT } from '../i18n/I18nProvider.jsx'
import LiveElapsed from './LiveElapsed.jsx'

const FILE_PATH_SUMMARY_TOOLS = new Set(['read_file', 'write_file', 'edit_file'])
const COMMAND_ARTIFACT_TOOLS = new Set(['bash_exec', 'run_command'])

function stepKindLabelSuffix(kind) {
  const value = String(kind || 'other')
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`
}

// Everyday tools read as the verb; the rest keep their own richer name — see
// STEP_VERB_TOOLS in lib/toolStepKinds.js.
function stepRowLabel(name, kind, t) {
  return stepUsesVerbLabel(name)
    ? t(`toolActivity.kind${stepKindLabelSuffix(kind)}`)
    : toolCallLabel(name, t)
}

/**
 * The command as it was run — a shell line, not its JSON envelope. It still goes
 * through the same redaction and length bound as any other detail: a credential
 * on the command line must not become visible just because the command is
 * presented without its envelope.
 */
function commandLine(args) {
  const raw = Array.isArray(args?.command) ? args.command.join(' ') : args?.command
  if (typeof raw !== 'string' || !raw.trim()) return ''
  return redactSensitiveText(raw.trim()).slice(0, 12000)
}

function isManagedArtifact(artifact) {
  return Boolean(artifact && typeof artifact === 'object' && String(artifact.id || '').trim() && managedArtifactHref(artifact))
}

function managedArtifactHref(artifact) {
  const raw = String(artifact?.url || '').trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw, 'http://artifact.local')
    if (parsed.origin !== 'http://artifact.local' || !parsed.pathname.startsWith('/api/artifacts/')) return ''
    return withDownloadToken(`${parsed.pathname}${parsed.search}${parsed.hash}`)
  } catch {
    return ''
  }
}

function normalizedFilename(value) {
  return String(value || '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLocaleLowerCase() || ''
}

function exactSummaryArtifact(name, args, artifacts) {
  if (!FILE_PATH_SUMMARY_TOOLS.has(name) || typeof args.path !== 'string') return null
  const expectedFilename = normalizedFilename(args.path)
  if (!expectedFilename) return null
  const matches = artifacts.filter((artifact) => normalizedFilename(artifact.filename || artifact.title) === expectedFilename)
  return matches.length === 1 ? matches[0] : null
}

function StepKindIcon({ kind }) {
  const props = { className: 'chat-tool-kind-icon', 'aria-hidden': true }
  if (kind === STEP_KIND.COMMAND) return <Terminal {...props} />
  if (kind === STEP_KIND.CONSULT) return <FileText {...props} />
  if ([STEP_KIND.WRITE, STEP_KIND.EDIT, STEP_KIND.CREATE].includes(kind)) return <FilePenLine {...props} />
  if (kind === STEP_KIND.SEARCH) return <Search {...props} />
  return <Wrench {...props} />
}

function formatCommandOutput(resultValue, fallback) {
  if (resultValue == null || resultValue === '') return fallback
  let parsed = null
  if (typeof resultValue === 'string') {
    try { parsed = JSON.parse(resultValue) } catch { parsed = null }
  } else if (typeof resultValue === 'object') {
    parsed = resultValue
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const parts = []
    if (typeof parsed.stdout === 'string' && parsed.stdout.trim()) parts.push(parsed.stdout.trimEnd())
    if (typeof parsed.stderr === 'string' && parsed.stderr.trim()) parts.push(parsed.stderr.trimEnd())
    if (typeof parsed.error === 'string' && parsed.error.trim() && !parts.length) parts.push(parsed.error.trim())
    if (parsed.ok === false && typeof parsed.code === 'string' && parsed.code.trim()) {
      parts.unshift(`[${parsed.code.trim()}]`)
    }
    if (parts.length > 0) return redactSensitiveText(parts.join('\n')).slice(0, 12000)
    if (parsed.ok === true && Number.isInteger(parsed.exitCode) && parsed.exitCode === 0) {
      return '(exit 0)'
    }
  }
  return formatDetails(resultValue, fallback)
}

function formatDetails(value, fallback) {
  if (value == null || value === '') return fallback
  if (typeof value !== 'string') {
    try { return redactSensitiveText(JSON.stringify(value, null, 2)).slice(0, 12000) } catch { return redactSensitiveText(value).slice(0, 12000) }
  }
  try { return redactSensitiveText(JSON.stringify(JSON.parse(value), null, 2)).slice(0, 12000) } catch { return redactSensitiveText(value).slice(0, 12000) }
}

function authorizationLabel(authorization, t) {
  if (!authorization || typeof authorization !== 'object') return ''
  if (authorization.kind === 'standing_rule') {
    return authorization.scope
      ? t('chatMessages.toolStandingRuleScope', { scope: authorization.scope })
      : t('chatMessages.toolStandingRule')
  }
  return authorization.kind ? String(authorization.kind) : ''
}

function openArtifactLink(event, onOpenArtifact, artifact, call) {
  event.stopPropagation()
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  onOpenArtifact(artifact, call)
}

function formatCompletedDuration(startedAt, completedAt) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt < startedAt) return ''
  const ms = completedAt - startedAt
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
  const sec = ms / 1000
  if (sec < 10) return `${sec.toFixed(1)}s`
  const whole = Math.floor(sec)
  if (whole < 60) return `${whole}s`
  return `${Math.floor(whole / 60)}m ${whole % 60}s`
}

function workspaceBasename(rawPath) {
  const parts = String(rawPath || '').trim().replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] || ''
}

function CopyDetailButton({ kind, label, value, showText = false }) {
  const { t } = useT()
  const [copied, setCopied] = useState(false)
  const timerRef = useRef(null)
  useEffect(() => () => { if (timerRef.current) window.clearTimeout(timerRef.current) }, [])
  const copy = (event) => {
    event.stopPropagation()
    void copyTextToClipboard(value).then(() => {
      setCopied(true)
      if (timerRef.current) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setCopied(false), 1600)
    }).catch(() => {})
  }
  return (
    <button
      type="button"
      data-testid={`tool-detail-copy-${kind}`}
      aria-label={copied ? t('chatMessages.copied') : t('chatMessages.toolCopyDetail', { label })}
      className={`chat-tool-copy-btn ${copied ? 'is-copied' : ''}`}
      onClick={copy}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {showText && <span>{copied ? t('chatMessages.copied') : t('chatMessages.copy')}</span>}
    </button>
  )
}

function DetailSection({ kind, label, value, live = false, command = false }) {
  return (
    <div className="chat-tool-detail-section" data-testid={`tool-detail-${kind}`}>
      <div className="chat-tool-detail-heading">
        <span>{label}</span>
        <CopyDetailButton kind={kind} label={label} value={value} />
      </div>
      <pre
        className={live ? 'chat-tool-live-output' : undefined}
        data-command={command ? 'true' : undefined}
        data-testid={live ? 'tool-live-output' : undefined}
        tabIndex="0"
      >
        {value}
      </pre>
    </div>
  )
}

function EditDiffDetailSection({ diffView, label }) {
  return (
    <div className="chat-tool-detail-section" data-testid="tool-detail-arguments">
      <div className="chat-tool-detail-heading">
        <span>{diffView.path ? `${label} · ${diffView.path}` : label}</span>
        <CopyDetailButton kind="arguments" label={label} value={diffView.raw} />
      </div>
      <pre className="chat-tool-diff-pre" tabIndex="0">
        {diffView.lines.map((line, index) => (
          <span key={index} className={`chat-tool-diff-line is-${line.type}`}>
            <span className="chat-tool-diff-sign">
              {line.type === 'add' ? '+' : line.type === 'del' ? '−' : line.type === 'meta' ? '' : ' '}
            </span>
            <span className="chat-tool-diff-text">{line.text}</span>
          </span>
        ))}
      </pre>
    </div>
  )
}

function VisualInspectionResultSection({ label, resultText, visualView }) {
  return (
    <div className="chat-tool-detail-section" data-testid="tool-detail-result">
      <div className="chat-tool-detail-heading">
        <span>{visualView.badges.length > 0 ? `${label} · ${visualView.badges.join(' · ')}` : label}</span>
        <CopyDetailButton kind="result" label={label} value={visualView.path || resultText} />
      </div>
      {visualView.dataUrl ? (
        <div className="chat-tool-visual-preview">
          <img src={visualView.dataUrl} alt={visualView.path || label} loading="lazy" />
        </div>
      ) : (
        <pre tabIndex="0">{visualView.path || resultText}</pre>
      )}
    </div>
  )
}

function GenericCardContent({
  args,
  argumentsText,
  authorization,
  call,
  label,
  resultText,
  resultValue,
  t,
}) {
  const editDiff = extractEditDiffView(call.name, args)
  const writeView = !editDiff ? extractWriteContentView(call.name, args) : null
  const readableFile = call.status === 'success' ? extractReadableFileResult(call.name, resultValue) : null
  const visualView = call.status === 'success' ? extractVisualInspectionView(call.name, resultValue) : null
  const resultLabel = call.status === 'error' ? t('chatMessages.toolError') : t('chatMessages.toolResult')
  return (
    <>
      <div className="chat-tool-generic-head">
        <span className="chat-tool-terminal-dot" data-status={call.status || 'running'} aria-hidden="true" />
        <code className="chat-tool-raw-name">{call.name || label}</code>
        {authorization && <span className="chat-tool-authorization" title={authorization}>{authorization}</span>}
      </div>
      {editDiff ? (
        <EditDiffDetailSection diffView={editDiff} label={t('chatMessages.toolArguments')} />
      ) : writeView ? (
        <DetailSection
          kind="arguments"
          label={writeView.path ? `${t('chatMessages.toolArguments')} · ${writeView.path} (${writeView.lineCount}L)` : t('chatMessages.toolArguments')}
          value={writeView.text}
        />
      ) : (
        <DetailSection kind="arguments" label={t('chatMessages.toolArguments')} value={argumentsText} />
      )}
      {(call.status === 'success' || call.status === 'error') && (
        visualView ? (
          <VisualInspectionResultSection label={resultLabel} resultText={resultText} visualView={visualView} />
        ) : readableFile ? (
          <DetailSection
            kind="result"
            label={readableFile.meta ? `${resultLabel} · ${readableFile.meta}` : resultLabel}
            value={readableFile.text}
          />
        ) : (
          <DetailSection kind="result" label={resultLabel} value={resultText} />
        )
      )}
    </>
  )
}

function TerminalCardContent({
  argumentsText,
  authorization,
  call,
  cwdLabel,
  resultText,
  t,
}) {
  const showResult = call.status === 'success' || call.status === 'error'
  const showLive = call.status === 'running' && Boolean(call.liveOutput)
  const resultLabel = call.status === 'error' ? t('chatMessages.toolError') : t('chatMessages.toolResult')
  return (
    <>
      <div className="chat-term-cmd-zone" data-testid="tool-detail-arguments">
        <span className="sr-only">{t('chatMessages.toolArguments')}</span>
        <div className="chat-term-cmd-row">
          <span className="chat-tool-terminal-dot" data-status={call.status || 'running'} aria-hidden="true" />
          <code className="chat-tool-raw-name sr-only">{call.name}</code>
          {cwdLabel && <span className="chat-term-cwd" title={cwdLabel}>{cwdLabel}</span>}
          <pre data-command="true" className="chat-term-cmd-pre" tabIndex="0">{argumentsText}</pre>
          <CopyDetailButton kind="arguments" label={t('chatMessages.toolArguments')} value={argumentsText} showText />
        </div>
        {authorization && <div className="chat-term-auth" title={authorization}>{authorization}</div>}
      </div>
      {call.status === 'running' && call.outputReplay === 'live_only' && (
        <div className="chat-tool-output-replay-note" data-testid="tool-output-replay-note">
          {t('chatMessages.toolLiveOutputReplayNote')}
        </div>
      )}
      {showResult && (
        <div className="chat-term-out-zone" data-testid="tool-detail-result">
          <span className="sr-only">{resultLabel}</span>
          <div className="chat-term-out-copy">
            <CopyDetailButton kind="result" label={resultLabel} value={resultText} />
          </div>
          <pre className="chat-term-out-pre" tabIndex="0">{resultText}</pre>
        </div>
      )}
      {showLive && (
        <div className="chat-term-out-zone" data-testid="tool-detail-live">
          <div className="chat-term-out-copy">
            <CopyDetailButton kind="live" label={t('chatMessages.toolLiveOutput')} value={call.liveOutput} />
          </div>
          <pre className="chat-term-out-pre chat-tool-live-output" data-testid="tool-live-output" tabIndex="0">{call.liveOutput}</pre>
        </div>
      )}
    </>
  )
}

function ToolCallCard({ call, artifacts = [], onOpenArtifact, expanded, onToggle, workspacePath = '' }) {
  const { t } = useT()
  const detailsId = `tool-step-details-${useId().replace(/:/g, '')}`
  if (!call || typeof call.name !== 'string' || !call.name.trim()) return (
    <article className="rounded-control border border-ink/10 bg-paper-2 px-3 py-2 text-xs text-ink-soft" data-status="unavailable" role="listitem">
      {t('toolActivity.emptyCall')}
    </article>
  )
  // The row reads as what the agent was doing (终端 / 编辑 / 搜索 …), not as the
  // runtime's tool name; the step number is still handed to plugin contributions
  // by the trace, it is just no longer drawn on the row itself.
  const kind = stepKindForTool(call.name)
  const args = parseToolArgs(call.arguments)
  const label = call.name === 'draft_text' && args.line ? t('toolActivity.kindConsult') : stepRowLabel(call.name, kind, t)
  const changeStats = toolCallChangeStats(call, { workspacePath })
  const result = call.name === 'read_file' && call.status === 'success' ? callResult(call) : null
  const range = result?.ok === true && result.executed !== false && Number.isSafeInteger(result.offset) && result.offset >= 0
    && Number.isSafeInteger(result.returnedLines) && result.returnedLines > 0
    ? ' · ' + t('chatMessages.readRange',{ start:result.offset+1, end:result.offset+result.returnedLines }) : ''
  const rawSummary = summarizeToolArgs(call.name, args, t) + range
  const summary = redactSensitiveText(rawSummary === t('chatMessages.toolEmptyValue') ? t('toolActivity.summaryUnavailable') : rawSummary)
  const matchedArtifacts = findToolCallArtifacts(call, artifacts).filter(isManagedArtifact)
  const summaryArtifact = exactSummaryArtifact(call.name, args, matchedArtifacts)
  const summaryCanOpen = Boolean(summaryArtifact && typeof onOpenArtifact === 'function')
  const commandArtifacts = COMMAND_ARTIFACT_TOOLS.has(call.name) && typeof onOpenArtifact === 'function' ? matchedArtifacts : []
  const authorization = authorizationLabel(call.approvalAuthorization, t)
  // A refusal is a decision about the call, not a failure of it: the reader
  // gets the sentence that belongs to the decision, not the tool result's
  // instruction to the model.
  const approvalReasonKey = approvalToolReasonKey(call)
  const errorFacts = approvalReasonKey ? [] : toolFailureFacts(call, t)
  const failureSummary = approvalReasonKey ? '' : toolFailureSummary(call, t)

  // A step reports itself with words and colour, not with a glyph: the mark is
  // reserved for the row's own status, and only when it is not a plain success.
  const awaitingStart = call.status === 'running' && call.awaitingExecutionStart === true && !Number.isFinite(call.startedAt)
  let statusText = t(awaitingStart ? 'chatMessages.toolAwaitingStart' : 'chatMessages.toolRunning')
  if (call.status === 'success') statusText = t('chatMessages.toolCompleted')
  else if (call.status === 'error') statusText = t('chatMessages.toolFailed')
  else if (call.status === 'cancelled') statusText = t('chatMessages.toolStopped')
  // A refusal is about this call, while an approval elsewhere on the turn
  // says nothing about whether this step started.
  const approvalStatusKey = approvalToolStatusKey(call)
  if (approvalStatusKey) statusText = t(approvalStatusKey)
  const approvalState = effectiveApprovalState(call)
  const executionUnconfirmed = approvalState === APPROVAL_TOOL_STATE.UNCONFIRMED

  const resultValue = call.status === 'error' ? (call.result || call.error) : call.result
  // A command step shows the command itself: the envelope adds nothing and the
  // line is what the reader came to read.
  const bareCommand = kind === STEP_KIND.COMMAND ? commandLine(args) : ''
  const argumentsText = bareCommand || formatDetails(call.arguments, t('chatMessages.toolNoArguments'))
  const resultText = kind === STEP_KIND.COMMAND && call.status !== 'error'
    ? formatCommandOutput(resultValue, t('chatMessages.toolEmptyResult'))
    : formatDetails(resultValue, call.status === 'error' ? t('chatMessages.toolUnknownError') : t('chatMessages.toolEmptyResult'))
  const isExpanded = expanded === true

  return (
    <article className="chat-tool-step" data-testid="tool-call-step" data-status={call.status || 'running'} data-kind={stepKindForTool(call.name)} data-approval-state={approvalState || undefined} role="listitem">
      <div className="chat-tool-step-body">
        <header className="chat-tool-step-header chat-tool-step-header-compact" data-expanded={isExpanded ? 'true' : 'false'} onClick={() => onToggle?.()}>
          <StepKindIcon kind={kind} />
          <span className="chat-tool-label">{label}</span>
          <span className="chat-tool-action">
            {summaryCanOpen ? (
              <a href={managedArtifactHref(summaryArtifact)} target="_blank" rel="noopener noreferrer" className="chat-tool-summary chat-tool-summary-button text-left underline decoration-current/30 underline-offset-2 hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/45" title={summary} data-testid="tool-summary-open" onClick={(event) => openArtifactLink(event, onOpenArtifact, summaryArtifact, call)}>{summary}</a>
            ) : <span className="chat-tool-summary" data-technical={FILE_PATH_SUMMARY_TOOLS.has(call.name) || COMMAND_ARTIFACT_TOOLS.has(call.name) || undefined} title={summary}>{summary}</span>}
          </span>
          {changeStats && (
            <span className="chat-tool-diffstat" data-testid="tool-diffstat" aria-label={t('chatMessages.progressChanges', changeStats)}>
              <span className="chat-tool-diffstat-add">+{changeStats.additions}</span>
              {changeStats.deletions > 0 && <span className="chat-tool-diffstat-del">-{changeStats.deletions}</span>}
            </span>
          )}
          <span className="chat-tool-status" data-status={call.status || 'running'}>
            {call.status === 'success' ? <span className="sr-only">{statusText}</span> : <span>{statusText}</span>}
            {call.status === 'running'
              ? executionUnconfirmed || awaitingStart
                ? null
                : <LiveElapsed className="chat-tool-elapsed" startedAt={call.startedAt} />
              : approvalReasonKey || !formatCompletedDuration(call.startedAt, call.completedAt)
                ? null
                : <span className="chat-tool-elapsed tabular-nums" data-testid="tool-step-duration">{formatCompletedDuration(call.startedAt, call.completedAt)}</span>}
          </span>
          <button type="button" className="chat-tool-step-toggle" data-testid="tool-step-toggle" aria-expanded={isExpanded} aria-controls={detailsId} aria-label={isExpanded ? t('chatMessages.collapseToolDetails') : t('chatMessages.expandToolDetails')} onClick={(event) => { event.stopPropagation(); onToggle?.() }}><ChevronDown aria-hidden="true" /></button>
        </header>

        {approvalReasonKey && (
          <p className="chat-tool-failure-summary" data-testid="tool-approval-reason">{t(approvalReasonKey)}</p>
        )}
        {failureSummary && (
          <p className="chat-tool-failure-summary" data-testid="tool-failure-summary">{failureSummary}</p>
        )}

        {commandArtifacts.length > 0 && (
          <div className="chat-tool-artifact-links" data-testid="tool-artifact-links">
            {commandArtifacts.map((artifact) => (
              <a key={artifact.id} href={managedArtifactHref(artifact)} target="_blank" rel="noopener noreferrer" data-testid="tool-artifact-open" className="chat-tool-artifact-link" title={artifact.filename || artifact.title} onClick={(event) => openArtifactLink(event, onOpenArtifact, artifact, call)}>
                <FileText aria-hidden="true" /><span className="chat-output-file-name">{artifact.filename || artifact.title}</span>
              </a>
            ))}
          </div>
        )}

        {isExpanded && (
          <section
            id={detailsId}
            className={`chat-tool-details-card ${kind === STEP_KIND.COMMAND ? 'chat-tool-terminal-card' : 'chat-tool-generic-card'}`}
            data-testid="tool-step-details"
            data-status={call.status || 'running'}
          >
            {kind === STEP_KIND.COMMAND ? (
              <TerminalCardContent
                argumentsText={argumentsText}
                authorization={authorization}
                call={call}
                cwdLabel={workspaceBasename(args?.cwd || workspacePath)}
                resultText={resultText}
                t={t}
              />
            ) : (
              <GenericCardContent
                args={args}
                argumentsText={argumentsText}
                authorization={authorization}
                call={call}
                label={label}
                resultText={resultText}
                resultValue={resultValue}
                t={t}
              />
            )}
            {call.status === 'error' && (errorFacts.length > 0 || call.errorHint) && (
              <div className="chat-tool-error-context">
                {errorFacts.length > 0 && <div className="chat-tool-error-facts">{errorFacts.map((fact) => <span key={fact}>{fact}</span>)}</div>}
                {/* A schema rejection's hint is an instruction to the model; the
                    summary above already tells the reader what happened. */}
                {call.errorHint && call.errorCode !== 'tool_arguments_validation_failed' && <div className="chat-tool-error-hint">{call.errorHint}</div>}
              </div>
            )}
          </section>
        )}
      </div>
    </article>
  )
}

export default memo(ToolCallCard)
