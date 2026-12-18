import { projectCheckName } from '../../../../shared/projectCheckNames.js'
import { redactSensitiveText } from '../../../../shared/sensitiveText.js'
import { messageScopeMatchesIndex, normalizeTrustedSessionScope } from '../../../lib/trustedSessionFileIndex.js'
import { sessionFileChanges, workspaceRelativePath } from '../../../lib/sessionChanges.js'
import { absolutePath, callArguments, callId, callName, callResult, isDryRunCall, pathContainsKey } from '../../../lib/toolCallMutationEvidence.js'
import { collectArtifacts } from '../rightWorkbench/rightWorkbenchArtifacts.js'

export const SECTIONS = ['outputs', 'changes', 'checks']

function displayName(value) {
  // The manifest contains names, never download URLs, absolute directories,
  // output text or commands. Preserve relative paths to distinguish duplicates.
  const clean = redactSensitiveText(value).replace(/[\p{Cc}]+/gu, ' ').replaceAll('\\', '/').trim()
  const path = clean.split(/[?#]/u)[0]
  const external = /^(?:[a-z]+:|\/)|(?:^|\/)\.\.(?:\/|$)/iu.test(path)
  return (external ? path.split('/').at(-1) : path).slice(0, 240)
}

function checkVerdict(call, result) {
  if (result.executed === false || result.denied) return 'notRun'
  if (result.cancelled || result.interrupted || result.timedOut || result.requiresUserVerification
    || result.systemFailure || result.failureKind === 'infrastructure'
    || result.passed === null || ['cancelled', 'interrupted'].includes(call.status)) return 'inconclusive'
  // Only explicit server verdicts count. A completed tool, exit code alone,
  // or a claim in the answer must never turn into a passing project check.
  if (result.verificationVerdict === 'passed' && result.ok === true && result.passed === true
    && !call.error && call.status !== 'error' && (result.exitCode == null || result.exitCode === 0)) return 'passed'
  if (result.verificationVerdict === 'failed' && result.passed !== true) return 'failed'
  return 'inconclusive'
}

function projectChangedAfter(changes, { messageIndex, callIndex, project }) {
  for (const { key, source, recursive } of changes) {
    if (source.messageIndex < messageIndex
      || (source.messageIndex === messageIndex && source.callIndex <= callIndex)) return false
    if (!project || pathContainsKey(project, key) || (recursive && pathContainsKey(key, project))) return true
  }
  return false
}

function recordedChecks(messages, changes, workspacePath) {
  const checks = new Map()
  messages.forEach((msg, index) => {
    const calls = msg?.meta?.toolCalls
    if (!Array.isArray(calls)) return
    calls.forEach((call, callIndex) => {
      if (!call || callName(call) !== 'run_project_check' || ['pending', 'running'].includes(call.status)) return
      const result = callResult(call)
      const name = projectCheckName(result?.check ?? callArguments(call)?.check)
      if (!result || !name || isDryRunCall(call, result)) return
      const key = JSON.stringify([msg.meta.serverTurnId || msg.id || index, callId(call) || callIndex])
      const verdict = checkVerdict(call, result)
      const project = (absolutePath(result.executionCwd) || absolutePath(result.cwd) || absolutePath(workspacePath))?.key
      const changedAfter = verdict === 'passed' && projectChangedAfter(changes, { messageIndex: index, callIndex, project })
      checks.set(key, {
        index, name, status: changedAfter ? 'changedAfter' : verdict,
      })
    })
  })
  return [...checks.values()].reverse()
}

function outputRow(file, workspacePath) {
  const name = displayName(file.filename || file.title || file.path)
  return {
    name, detail: file.path ? displayName(workspaceRelativePath(file.path, workspacePath)) : '',
    index: file.sourceMessageIndex,
    status: file.verificationPending ? 'pending' : file.verifiedLocalFile ? 'verified' : 'delivered',
    preview: file.previewArtifact || { messageId: file.messageId || '', content: '', preview: null, directFile: file },
  }
}

// Keep original indices: the transcript can be windowed and include off-screen
// turns. No data is fetched and nothing is inferred from assistant markdown.
export function sessionOutcomes({ messages = [], sessionId, ownerScope, workspacePath = '', latest = false }) {
  const scope = normalizeTrustedSessionScope({ sessionId, ownerScope })
  if (!scope) return { outputs: [], changes: [], checks: [], pending: null }
  const scoped = messages.map(msg => messageScopeMatchesIndex(msg, scope) ? msg : null)
  const start = latest ? Math.max(0, scoped.findLastIndex(msg => msg?.role === 'user')) : 0
  const selected = scoped.map((msg, index) => index >= start && msg?.role === 'assistant' ? msg : null)
  // Preserve all revocations even when the visible list is narrowed to one turn.
  const outputs = collectArtifacts(scoped, [], { outputsOnly: true })
    .filter(file => file.sourceMessageIndex >= start)
    .map(file => outputRow(file, workspacePath))
  const { files } = sessionFileChanges(selected, { workspacePath, includeSource: true })
  files.sort((a, b) => b.source.messageIndex - a.source.messageIndex || b.source.callIndex - a.source.callIndex)
  const changes = files.map(file => ({
    name: displayName(file.displayPath), index: file.source.messageIndex,
    status: file.operation || 'modified',
    detail: file.reported ? `+${file.reported.additions}  −${file.reported.deletions}` : '',
    source: file.source,
  }))
  const checks = recordedChecks(selected, files, workspacePath)
  const last = scoped.findLastIndex(msg => msg?.role === 'user' || msg?.role === 'assistant')
  const failures = selected[last]?.meta?.serverFailure?.taskVerification?.checks
  const count = Array.isArray(failures) ? failures.filter(item =>
    ['failed', 'indeterminate', 'rerun_required', 'stale'].includes(item?.status)).length : 0
  return { outputs, changes, checks, pending: count ? { count, index: last } : null }
}

export function outcomeLabel(row, t) {
  return t(`workbench.outcome.${row.status}`)
}

export function outcomeManifest(data, t, latest = false) {
  const lines = [t('workbench.outcome.title') + ' · ' + t(latest ? 'workbench.outcome.latest' : 'workbench.outcome.all')]
  if (data.pending) lines.push(t('workbench.outcome.unresolved', data.pending))
  for (const section of SECTIONS) {
    const rows = data[section]
    if (!rows.length) continue
    lines.push('', t(`workbench.outcome.${section}`) + ' (' + rows.length + ')')
    for (const row of rows.slice(0, 100)) {
      const detail = row.detail && row.detail !== row.name ? ' · ' + row.detail : ''
      lines.push(`- ${row.name || t('workbench.untitledArtifact')}${detail} · ${outcomeLabel(row, t)}`)
    }
    if (rows.length > 100) lines.push(t('workbench.outcome.omitted', { count: rows.length - 100 }))
  }
  lines.push('', t('workbench.outcome.historyNote'))
  return lines.join('\n')
}
