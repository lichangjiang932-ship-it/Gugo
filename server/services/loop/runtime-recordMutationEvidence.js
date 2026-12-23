import { createRequestedMutationContract } from './requestedMutationContract.js'
import { isRequiredRequestedTarget } from './existingHtmlDelivery.js'
import { cleanupTargetsFromReceipts, recoverCleanupTargets, trackInspectedHtmlSource } from './runtimeState.js'
import path from 'node:path'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../../utils/toolSchemaMetadata.js'
import { GENERATED_ARTIFACT_TYPE } from '../../utils/artifactToolPolicy.js'
import { extractMutationTargets } from './heuristics/deletionTargets.js'
import { isCommandExecutionTool } from './heuristics/htmlArtifactInput.js'
import { isMutationExecutionCall } from './heuristics/mutationClassification.js'
import { isProbeLikeCall } from './heuristics/executionRecovery.js'
import { PROBE_SCRIPT_PATH } from './heuristics/constants.js'
import { probePathsFromCall } from './heuristics/executionRecovery.js'
import { hasInlinePythonMutation, normalizeMutationTarget, targetsMatch } from './heuristics/mutationClassification.js'

/**
 * Whether a probe-named script this turn wrote can change files. A Python script
 * is read the way inline `python -c` already is; a script in any other language,
 * or one changed by an edit or patch whose whole body is not in hand, cannot be
 * shown harmless and counts as able to.
 */
function authoredScriptCanMutate(call, path) {
  const content = typeof call?.args?.content === 'string' ? call.args.content : null
  if (call?.name !== 'write_file' || content === null) return true
  if (!/\.py$/i.test(path)) return true
  return hasInlinePythonMutation(content)
}

/**
 * Running a probe-named script is exploration only while nothing says otherwise.
 * A script this turn wrote with file-writing code in it is the model's own code:
 * naming it `probe_*.py` must not let it edit sources or write deliverables
 * outside the verification debt every other execution creates. The same holds
 * for any command whose executor reports the files it changed. The convergence
 * counter may still call such a run exploratory; the debt below does not.
 */
function rememberAuthoredProbeScripts(s, call, succeeded) {
  if (!succeeded || isCommandExecutionTool(call)) return
  for (const path of probePathsFromCall(call)) {
    if (!PROBE_SCRIPT_PATH.test(path)) continue
    const target = normalizeMutationTarget(path)
    if (!target) continue
    if (authoredScriptCanMutate(call, path)) s.mutatingProbeScripts.add(target)
    else s.mutatingProbeScripts.delete(target)
  }
}

function runsMutatingProbe(s, call) {
  if (!s.mutatingProbeScripts?.size || !isProbeLikeCall(call)) return false
  return [...s.mutatingProbeScripts].some((script) => s.commandReferencesTarget(call, script))
}

function reportedChangedPaths(result) {
  return Array.isArray(result?.changedPaths) && result.changedPaths.length > 0
}

const absoluteRepairPath = value => typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value)

function concreteRepairPaths(call, result) {
  if (result?.ok !== true || result.executed === false || result.changed === false || result.dryRun || result.dry_run) return []
  if (isCommandExecutionTool(call)) {
    return (Array.isArray(result.verifiedOutputs) ? result.verifiedOutputs : [])
      .filter(output => output?.type === 'file' && (output.contentChanged === true || output.status === 'created'))
      .map(output => output.absolutePath).filter(absoluteRepairPath)
  }
  if (!BUILTIN_FILE_EDIT_TOOL_NAMES.includes(call?.name)) return []
  // Unified patches report the surviving output files separately from touched
  // paths, including deletions. Legacy touched-only patch receipts are not proof.
  const unified = call.name === 'apply_patch' || (call.name === 'patch_file' && typeof call.args?.patch === 'string' && call.args.patch.trim())
  const paths = unified ? result.writtenAbsolutePaths : result.changedAbsolutePaths
  return Array.isArray(paths) ? paths.filter(absoluteRepairPath) : []
}

/** Keep the host's required-output receipt and ordinary progress decision together. */
export function recordMutationEvidence(s, outcome, call, succeeded, execution) {

  const { semanticControlCall, productiveExecution } = execution
  rememberAuthoredProbeScripts(s, call, succeeded)
  const remaining = s.executionEvidenceRetries > 0 ? s.requestedMutationContract.missing().length : 0
  const requested = !semanticControlCall && succeeded
    && isMutationExecutionCall(call, outcome.artifactId, s.executionScope)
    && s.requestedMutationContract.record(s.requestedMutationContract.requiresConcreteMutationEvidence
      ? concreteRepairPaths(call, outcome.result)
      : [...extractMutationTargets(call, outcome.result)])
  // Count consecutive stalled completions, not the number of distinct files in
  // the task. Editing an already satisfied target cannot replenish this credit.
  if (requested && remaining > s.requestedMutationContract.missing().length) s.executionEvidenceRetries = 0
  const probeWithEffect = !semanticControlCall && succeeded && s.executionConvergenceEnabled
    && !productiveExecution && isCommandExecutionTool(call)
    && isMutationExecutionCall(call, outcome.artifactId, s.executionScope)
    && (runsMutatingProbe(s, call) || reportedChangedPaths(outcome.result))
  const mutated = requested || probeWithEffect || (!semanticControlCall && (s.executionConvergenceEnabled
    ? productiveExecution
    : succeeded && isMutationExecutionCall(call, outcome.artifactId, s.executionScope)))
  if (mutated) {
    s.mutationExecutionObserved = true
    s.priorOutcomeMutationObserved = true
    s.mutationSteeringPending = false
  }
  return mutated
}

const MAX_EXTERNAL_APP_LAUNCHES = 16
const CONTENT_BINDING_SHA256 = /^[a-f0-9]{64}$/u
export const PATCH_DIGEST_UNAVAILABLE = 'patch_digest_unavailable'

function bindingKey(target) {
  const normalized = normalizeMutationTarget(target)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function normalizeExternalAppLaunches(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => typeof entry?.label === 'string'
    && entry.label.length > 0 && entry.label.length <= 200).slice(-MAX_EXTERNAL_APP_LAUNCHES)
    .map((entry) => ({ label: entry.label, verified: entry.verified === true }))
}

function launchedApplication(command) {
  const text = String(command || '')
  if (!/\b(?:start|Start-Process)\b/iu.test(text)) return null
  const paths = [...text.matchAll(/["']([^"'\r\n]+[.](?:lnk|exe))["']/giu)]
  const target = paths.at(-1)?.[1]?.split(/[\\/]/u).at(-1)?.replace(/[.](?:lnk|exe)$/iu, '')
  return target && target.length <= 200 ? target : null
}

function comparableWindowTitle(label) {
  return String(label).replace(/\s+\d+(?:[.]\d+)*(?:\s+(?:CE|Community|Edition))*$/iu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

/** A successful shell submission is not evidence that an application window exists. */
export function recordExternalAppEvidence(s, call, result) {
  if (result?.ok !== true || result.isError === true) return
  if (call?.name === 'bash_background') {
    const label = launchedApplication(call.args?.command)
    if (!label) return
    const pending = normalizeExternalAppLaunches(s.externalAppLaunches).filter((entry) => entry.label !== label)
    if (pending.length >= MAX_EXTERNAL_APP_LAUNCHES) s.externalAppLaunchOverflow = true
    s.externalAppLaunches = [...pending, { label, verified: false }].slice(-MAX_EXTERNAL_APP_LAUNCHES)
    return
  }
  if (!/^mcp__.+__(?:Snapshot|Screenshot|State[_-]?Tool)$/iu.test(String(call?.name || ''))) return
  const text = (Array.isArray(result.content) ? result.content : [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text.slice(0, 64_000)).join('\n').slice(0, 128_000)
  const titles = text.split(/\r?\n/u).flatMap((line) => {
    const match = line.match(/^\s*(?:Active\s+Window|Foreground\s+Window|Window\s+Title)\s*[:：]\s*(.+)$/iu)
    return match ? [comparableWindowTitle(match[1])] : []
  })
  s.externalAppLaunches = normalizeExternalAppLaunches(s.externalAppLaunches).map((entry) => {
    const target = comparableWindowTitle(entry.label)
    return { ...entry, verified: entry.verified || (target.length >= 4 && titles.some((title) => title.includes(target))) }
  })
}

export function hasUnverifiedExternalAppLaunch(s) {
  return s.externalAppLaunchOverflow === true || normalizeExternalAppLaunches(s.externalAppLaunches).some((entry) => !entry.verified)
}

/** Null denotes a legacy result; an empty modern receipt proves no surviving writes. */
export function observedPatchFileDigests(result) {
  if (!Array.isArray(result?.writtenFileDigests)) return null
  if (result.ok !== true || result.executed === false || result.dryRun || result.dry_run) return []
  return result.writtenFileDigests.filter(item => absoluteRepairPath(item?.path)
    && typeof item.sha256 === 'string' && CONTENT_BINDING_SHA256.test(item.sha256))
}

export function observedPatchPaths(result) {
  const counts = result?.patchPathCounts
  if (!counts || result.executed === false || result.dryRun || result.dry_run || result.ok !== true) return null
  const writes = observedPatchFileDigests(result) || []
  const removed = Array.isArray(result.removedAbsolutePaths) ? result.removedAbsolutePaths.filter(absoluteRepairPath) : []
  return { writes, removed, complete: writes.length === counts.written && removed.length === counts.removed }
}

/** Track expected written SHA-256 digests so read-backs verify actual written bytes. */
export function createMutationContentBinding(restored = {}, restoredMismatches = []) {
  const expected = new Map(Object.entries(restored && typeof restored === 'object' ? restored : {})
    .map(([target, digest]) => [bindingKey(target), String(digest || '')])
    .filter(([target, digest]) => target && (CONTENT_BINDING_SHA256.test(digest) || digest === PATCH_DIGEST_UNAVAILABLE)))
  const mismatched = new Set((Array.isArray(restoredMismatches) ? restoredMismatches : [])
    .map(bindingKey).filter(target => expected.has(target)))

  return Object.freeze({
    observe(targets, result, scope) {
      const patchOutputs = observedPatchFileDigests(result)
      const digest = String(result?.sha256 || '')
      const single = [...targets].length === 1
      for (const rawTarget of targets) {
        const target = bindingKey(rawTarget)
        if (!target) continue
        const aliases = [...expected.keys()].filter(candidate => targetsMatch(candidate, target, scope))
        if (patchOutputs) {
          // A touched path can be a deletion or a no-op; don't replace its
          // expectation unless the executor actually wrote that file.
          const matches = patchOutputs.filter(entry => targetsMatch(entry.path, target, scope))
          if (matches.length !== 1) continue
          for (const alias of [...aliases, target]) expected.set(alias, matches[0].sha256)
        } else {
          for (const alias of [...aliases, target]) {
            if (single && CONTENT_BINDING_SHA256.test(digest)) expected.set(alias, digest)
            else expected.delete(alias)
          }
        }
        for (const alias of [...aliases, target]) mismatched.delete(alias)
      }
    },
    observeRead(target, result, scope) {
      const digest = String(result?.sha256 || '')
      if (!CONTENT_BINDING_SHA256.test(digest)) return
      for (const [key, want] of expected) {
        if (!targetsMatch(key, target, scope)) continue
        if (digest === want) mismatched.delete(key)
        else mismatched.add(key)
      }
    },
    mismatches: () => [...mismatched],
    readMatches(target, result) {
      const want = expected.get(bindingKey(target))
      if (!want) return true
      return want !== PATCH_DIGEST_UNAVAILABLE && String(result?.sha256 || '') === want
    },
    expectedDigest(target) {
      return expected.get(bindingKey(target)) || null
    },
    markUnavailable(target) {
      expected.set(bindingKey(target), PATCH_DIGEST_UNAVAILABLE)
    },
    forget(target) {
      expected.delete(bindingKey(target))
      mismatched.delete(bindingKey(target))
    },
    serialize() {
      return Object.fromEntries(expected)
    },
  })
}

function isWorkspaceFileRequirement(s, file, action) {
  // A bare requested name of an expressly managed output belongs to the
  // artifact contract. Do not demand a second workspace copy or suppress a
  // different local source edit in a mixed edit-and-deliver task.
  if (!action.creation || !s.requiresPersistedArtifact || /[\\/]/u.test(file)
    || s.exactWorkspaceTargetPaths?.some(target => targetsMatch(target, file, s.executionScope))) return true
  const extension = path.extname(file).slice(1).toLowerCase()
  return ![...s.expectedArtifactTools].some(tool => {
    const type = GENERATED_ARTIFACT_TYPE[tool]
    return type === extension || (type === 'image' && /^(?:png|jpe?g|gif|webp|bmp|svg)$/u.test(extension))
      || (type === 'html' && extension === 'htm')
  })
}

export function restoreMutationContract(s) {
  s.requestedMutationContract = createRequestedMutationContract({
    text: s.executionIntentText,
    scope: s.executionScope,
    enabled: s.job?.origin === 'chat' && s.mutationExecutionRequested
      && !s.explicitReadOnlyConstraint && !s.generatedWorkflowStep,
    enforceScope: s.job?.origin === 'chat' && !s.generatedWorkflowStep,
    workspaceOutput: (file, action) => isWorkspaceFileRequirement(s, file, action),
    restored: s.restoredState?.completionGuards?.requestedMutationContract,
  })
  // Older checkpoints omitted cleanup candidates for inherited helpers and
  // temporary HTML. Recover hints only. Verification still needs a fresh listing.
  const history = s.restoredState?.messages || s.messages
  if (s.pendingMutationTargets.size && Array.isArray(history)) {
    const start = s.inheritedLocalMutationContinuation ? history.indexOf(s.previousUserMessage) : -1
    const fallback = history.findLastIndex(message => message?.role === 'user')
    const relevant = history.slice((start >= 0 ? start : fallback) + 1)
    const compacted = s.restoredState && history.some(message => message.meta?.compaction)
    const receipts = compacted && !s.pendingCleanupTargets.size
      ? s.toolDispatch.checkpointToolReceipts(s.job, s.restoredState.progress?.completedCallIds) : []
    const candidates = receipts.length
      ? cleanupTargetsFromReceipts(receipts, s.pendingMutationTargets, s.executionScope)
      : recoverCleanupTargets(relevant, s.pendingMutationTargets, s.executionScope)
    trackInspectedHtmlSource(s, relevant, candidates)
    for (const candidate of candidates) {
      if (!isRequiredRequestedTarget(s, candidate)) s.pendingCleanupTargets.add(candidate)
    }
  }
  if (s.inheritedLocalMutationContinuation && s.recoveredHistoricalTargets.objective
    && !s.restoredState?.completionGuards?.requestedMutationContract
    && !s.requestedMutationContract.requiresConcreteMutationEvidence) {
    // Paired writes count toward the original target list. They remain in
    // pendingMutationTargets until fresh readback verifies their contents.
    s.requestedMutationContract.record(s.recoveredHistoricalTargets.mutationTargets)
  }
}
