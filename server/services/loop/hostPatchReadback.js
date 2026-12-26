import path from 'node:path'
import { normalizeEditExistingPaths } from '../../../shared/existingFileEditScope.js'
import { currentExistingFileEditBinding } from '../../core/existingFileEditPolicy.js'
import { toolNameFromSpec } from './heuristics/htmlArtifactInput.js'
import { inspectBoundedRepairReadback } from './lightMutationDiskVerifier.js'
import { targetsMatch } from './heuristics/mutationClassification.js'
import { parseToolResultMessage } from './heuristics/capabilityChecks.js'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../../utils/toolSchemaMetadata.js'
import { normalizeHostVerificationHandoff } from '../../utils/hostVerificationHandoff.js'
import { HOST_EDIT_HANDOFF_ISSUE } from '../../../shared/finalAnswerAuditCodes.js'

export const HOST_PATCH_READBACK_MARKER = '[HOST PATCH READBACK]'
export const HOST_EDIT_HANDOFF_MARKER = '[HOST EDIT HANDOFF]'
const SCOPED_READBACK_LIMIT = 8
const SHA256 = /^[a-f0-9]{64}$/u

function mayUseHostEditHandoff(s) {
  // Caller policy is pinned with the turn's tool scope, not inferred from prose.
  // Keep actual verification debt for the terminal path to recheck.
  return Boolean(normalizeHostVerificationHandoff(s.toolsConfig)) && !s.requiresPersistedArtifact
    && s.pendingMutationTargets.size === 1 && !s.needsDeliverableSelection()
}

function observedReadBeforeFirstWrite(messages, target, projectDirectory) {
  const scope = { projectDirectory }
  const start = messages.findLastIndex(message => message?.role === 'user') + 1
  let readBeforeWrite = false
  for (const message of messages.slice(start)) {
    const name = message?.name
    if (name !== 'read_file' && !BUILTIN_FILE_EDIT_TOOL_NAMES.includes(name)) continue
    const receipt = parseToolResultMessage(message)
    if (receipt?.ok !== true || receipt.executed === false || receipt.dryRun || receipt.dry_run) continue
    if (name === 'read_file') {
      if (typeof receipt.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(receipt.sha256)
        && targetsMatch(receipt.absolutePath, target, scope)) readBeforeWrite = true
      continue
    }
    const paths = receipt.writtenAbsolutePaths ?? receipt.changedAbsolutePaths
    if (Array.isArray(paths) && paths.some(value => targetsMatch(value, target, scope))) return readBeforeWrite
  }
  return false
}

const PRE_WRITE_VERSION_FIELDS = new Set(['ok', 'code', 'status', 'retryable', 'error', 'hint'])
const INVALID_REFERENCE_FIELDS = new Set(['ok', 'code', 'executed', 'retryable', 'error'])

function isPreWriteVersionRejection(receipt) {
  // Accept only the normalized built-in pre-write errors. An additional field
  // may signal a partial write, an approval gate or an uncertain outcome.
  if (receipt?.ok !== false || typeof receipt.error !== 'string' || !receipt.error.trim()) return false
  if (receipt.code === 'FS_READ_REFERENCE_INVALID') {
    return receipt.executed === false && receipt.retryable === true && Object.keys(receipt).every(key => INVALID_REFERENCE_FIELDS.has(key))
  }
  if (receipt.retryable !== false
    || (Object.hasOwn(receipt, 'hint') && typeof receipt.hint !== 'string')) return false
  const status = receipt.code === 'FS_STALE_VERSION' ? 409 : receipt.code === 'FS_CHECKSUM_INVALID' ? 400 : null
  return status !== null && receipt.status === status && Object.keys(receipt).every(key => PRE_WRITE_VERSION_FIELDS.has(key))
}

function scopedEditReceipts(messages, names, root) {
  const start = messages.findLastIndex(message => message?.role === 'user')
  if (start < 0) return null
  const approved = new Map(names.map(name => [path.join(root, name), name]))
  const reads = new Set()
  const writes = new Map()
  for (const message of messages.slice(start + 1)) {
    if (message?.role !== 'tool' || !['read_file', 'edit_file'].includes(message.name)) continue
    const receipt = parseToolResultMessage(message)
    const confirmed = receipt?.ok === true && receipt.executed !== false && !receipt.dryRun && !receipt.dry_run
      && !receipt.truncated && !receipt._truncated
    if (message.name === 'read_file') {
      const absolute = approved.has(receipt?.absolutePath) ? receipt.absolutePath : null
      if (confirmed && absolute && !receipt.largeFileSlice && SHA256.test(receipt.sha256 || '')
        && ['workspace', 'grant'].includes(receipt.scope)) {
        reads.add(absolute)
      } else {
        const named = new Set([absolute, receipt?.path, receipt?._gugoResultMetadata?.path]
          .filter(candidate => approved.has(candidate)))
        if (named.size === 1) {
          const [target] = named
          reads.delete(target)
          writes.delete(approved.get(target))
        } else if (named.size > 1 || !confirmed || typeof receipt?.absolutePath !== 'string' || !path.isAbsolute(receipt.absolutePath)) {
          // Display paths can be relative to a different root. Only canonical
          // absolute evidence identifies a single target for invalidation.
          reads.clear()
          writes.clear()
        }
      }
      continue
    }
    if (isPreWriteVersionRejection(receipt)) {
      // Reject all earlier writes as proof after an unlocated version conflict.
      // Earlier reads are historical context only, never reusable version locks.
      writes.clear()
      continue
    }
    if (!confirmed || !Array.isArray(receipt.changedAbsolutePaths)) return null
    if (!receipt.changedAbsolutePaths.length) continue // A confirmed no-op is not a new edit.
    const [absolute] = receipt.changedAbsolutePaths
    const name = approved.get(absolute)
    if (receipt.changedAbsolutePaths.length !== 1 || !name || !reads.has(absolute) || !SHA256.test(receipt.sha256 || '')) return null
    writes.set(name, { name, absolute, sha256: receipt.sha256 })
    // Keep the historical read prerequisite. Only the last successful receipt,
    // current ledger digest and host byte read-back attest the later edit.
    if (writes.size > SCOPED_READBACK_LIMIT) return null
  }
  return writes.size >= 2 ? [...writes.values()] : null
}

async function scopedReadbackNames(s) {
  const binding = currentExistingFileEditBinding()
  const allowed = normalizeEditExistingPaths(s.toolsConfig)
  if (!binding || (allowed?.length || 0) < 2 || !normalizeHostVerificationHandoff(s.toolsConfig)
    || s.requiresPersistedArtifact || s.explicitReadOnlyConstraint || s.needsDeliverableSelection()) return null
  // Do not supersede the existing explicit single-target answer-only handoff,
  // even when auxiliary allowed files have historical successful writes.
  if (s.requestedMutationContract.requiresConcreteMutationEvidence && s.requestedMutationContract.snapshot().required.length === 1) return null
  const edits = scopedEditReceipts(s.convo, allowed, binding.root)
  if (!edits) return null
  for (const { name, absolute, sha256 } of edits) {
    const ledger = s.mutationContentBinding.expectedDigest(absolute) ?? s.mutationContentBinding.expectedDigest(name)
    if (s.signal?.aborted || ledger !== sha256 || binding.lookup(name)?.full !== absolute) return null
    const matches = await inspectBoundedRepairReadback(absolute, {
      resolveForFileTool: s.context?.runtime?.services?.resolveForFileTool, toolDispatch: s.toolDispatch,
      userId: s.job.userId, projectDirectory: binding.root,
      contentBinding: { expectedDigest: target => target === absolute ? sha256 : null },
    })
    if (!matches || s.signal?.aborted || binding.lookup(name)?.full !== absolute) return null
  }
  return edits.map(edit => edit.name).sort()
}

export async function refreshRepairReadbackCue(s, modelTools) {
  // Do not change the prompt or tool contract of a saved physical request.
  if (s.restoredModelInvocation || s.compactionCheckpoint?.modelInvocation) {
    return s.convo.some(message => message?.role === 'system' && typeof message.content === 'string'
      && message.content.startsWith(HOST_PATCH_READBACK_MARKER) && message.content.includes(`\n${HOST_EDIT_HANDOFF_MARKER} `))
  }
  const messages = s.convo.filter(message => message?.role !== 'system'
    || !message.content?.startsWith?.(HOST_PATCH_READBACK_MARKER))
  if (messages.length !== s.convo.length) s.convo.splice(0, s.convo.length, ...messages)
  if (s.job?.origin !== 'chat' || s.loopPolicyMode !== 'light' || s.signal?.aborted || s.appliedSteeringIds?.size
    || !s.mutationExecutionObserved || !s.hasRequiredExecutionEvidence() || !s.hasRequiredArtifacts()
    || s.hasPendingTaskVerificationRepair?.() || s.pendingDeletionTargets?.size
    || !modelTools.some(spec => toolNameFromSpec(spec) === 'read_file')) return
  const verified = await scopedReadbackNames(s)
  if (s.signal?.aborted) return
  if (verified) {
    const content = `${HOST_PATCH_READBACK_MARKER} The host read back these edited files and matched their committed byte digests: ${JSON.stringify(verified)}. This does not verify project tests or prove that the task is complete. Do not re-read solely to confirm these same bytes. If a necessary code check or edit remains, use the authorized tools for that step; otherwise summarize the changes and distinguish byte read-back from tests actually run.`
    s.convo.push({ role: 'system', content })
    await s.onModelPhase?.({ phase: 'host_patch_readback', iteration: s.iter })
    return false // An advisory read-back never removes tools or settles a requirement.
  }
  if (!s.requestedMutationContract.requiresConcreteMutationEvidence) return
  const [target, other] = s.requestedMutationContract.snapshot().required
  const projectDirectory = s.verificationProjectDirectory
  if (!target || other || [...s.pendingMutationTargets].some(value => !targetsMatch(value, target, { projectDirectory }))
    || !observedReadBeforeFirstWrite(s.convo, target, projectDirectory)) return
  if (!await inspectBoundedRepairReadback(target, {
    resolveForFileTool: s.context?.runtime?.services?.resolveForFileTool, toolDispatch: s.toolDispatch,
    userId: s.job.userId, projectDirectory, contentBinding: s.mutationContentBinding,
  })
    || s.signal?.aborted) return
  const handoff = mayUseHostEditHandoff(s)
  const common = `${HOST_PATCH_READBACK_MARKER} The host read back the requested file and matched the committed file digest. This does not verify project tests.`
  const instruction = handoff
    ? `\n${HOST_EDIT_HANDOFF_MARKER} The caller took responsibility for project tests. No tool calls are available. Return one visible assistant sentence summarizing the actual edit, and state that project tests were not run by the agent. Do not return an empty answer or put the summary only in reasoning.`
    : ' Do not re-read solely to verify these same bytes unless there is evidence of a later change. Still perform any requested checks that remain; if nothing else is required, summarize the edit and distinguish the read-back from tests actually run.'
  s.convo.push({ role: 'system', content: common + instruction })
  await s.onModelPhase?.({ phase: handoff ? 'host_edit_handoff' : 'host_patch_readback', iteration: s.iter })
  return handoff
}

/** Assign only an allow-listed shape to the already-normalized model reply. */
export function hostEditHandoffIssue(response) {
  if ((Array.isArray(response?.toolCalls) && response.toolCalls.length > 0) || response?.finishReason === 'tool_calls') {
    return HOST_EDIT_HANDOFF_ISSUE.toolProposal
  }
  if (['length', 'truncated'].includes(response?.finishReason)) return HOST_EDIT_HANDOFF_ISSUE.truncated
  // A compatibility provider may return reasoning markup as its content.
  // Surviving reasoning tags are never an acceptable visible handoff reply.
  const text = typeof response?.content === 'string' ? response.content.replace(/\p{Cf}/gu, '') : ''
  const hasVisibleWords = /[\p{L}\p{N}]/u.test(text)
  return hasVisibleWords && !/<\s*\/?\s*(?:think|analysis|reasoning)\b/iu.test(text) ? null : HOST_EDIT_HANDOFF_ISSUE.emptyText
}
