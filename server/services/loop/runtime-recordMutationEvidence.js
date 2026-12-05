import { extractMutationTargets, isCommandExecutionTool, isMutationExecutionCall, isProbeLikeCall } from '../toolLoopHeuristics.js'
import { PROBE_SCRIPT_PATH } from './heuristics/constants.js'
import { probePathsFromCall } from './heuristics/executionRecovery.js'
import { hasInlinePythonMutation, normalizeMutationTarget } from './heuristics/mutationClassification.js'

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

/** Keep the host's required-output receipt and ordinary progress decision together. */
export function recordMutationEvidence(s, outcome, call, succeeded, execution) {

  const { semanticControlCall, productiveExecution } = execution
  rememberAuthoredProbeScripts(s, call, succeeded)
  const requested = !semanticControlCall && succeeded
    && isMutationExecutionCall(call, outcome.artifactId, s.executionScope)
    && s.requestedMutationContract.record([...extractMutationTargets(call, outcome.result)])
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

/** Track expected written SHA-256 digests so read-backs verify actual written bytes. */
export function createMutationContentBinding(restored = {}) {
  const expected = new Map(Object.entries(restored && typeof restored === 'object' ? restored : {})
    .map(([target, digest]) => [normalizeMutationTarget(target), String(digest || '')])
    .filter(([target, digest]) => target && CONTENT_BINDING_SHA256.test(digest)))

  return Object.freeze({
    observe(targets, result) {
      const digest = String(result?.sha256 || '')
      const single = [...targets].length === 1
      for (const target of targets) {
        if (single && CONTENT_BINDING_SHA256.test(digest)) expected.set(target, digest)
        else expected.delete(target)
      }
    },
    readMatches(target, result) {
      const want = expected.get(normalizeMutationTarget(target))
      if (!want) return true
      return String(result?.sha256 || '') === want
    },
    expectedDigest(target) {
      return expected.get(normalizeMutationTarget(target)) || null
    },
    forget(target) {
      expected.delete(normalizeMutationTarget(target))
    },
    serialize() {
      return Object.fromEntries(expected)
    },
  })
}
