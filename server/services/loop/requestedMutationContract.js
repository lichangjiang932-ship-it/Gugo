import { createHash } from 'node:crypto'
import { explicitFileDirectives } from './requestedFileIntent.js'
import { createRequestedMutationGuard } from './requestedMutationGuard.js'
import { normalizeMutationTarget, targetIsWithinDirectory, targetsMatch } from './heuristics/mutationClassification.js'

const MAX_TARGETS = 512

function boundedTargets(values) {
  const targets = [...new Set(values)]
  if (targets.length > MAX_TARGETS || targets.some((value) => value.length > 4096)) {
    throw Object.assign(new RangeError('Requested-file contract exceeds its evidence storage limits.'), {
      code: 'REQUESTED_MUTATION_CONTRACT_LIMIT', retryable: false,
    })
  }
  return targets
}

function uniquePaths(values, scope) {
  const output = []
  for (const path of boundedTargets(values.map(value => normalizeMutationTarget(value)).filter(Boolean))) {
    if (!output.some(candidate => targetsMatch(path, candidate, scope))) output.push(path)
  }
  return output
}

function fileDirectivePaths(text, scope, workspaceOutput = () => true) {
  const { actions } = explicitFileDirectives(text)
  const protectedPaths = uniquePaths(actions.filter(action => action.protection).flatMap(action => action.paths), scope)
  let writes = []
  let exclusive = false
  for (const action of actions) {
    if (action.protection) continue
    const requested = uniquePaths(action.paths, scope).filter(path => workspaceOutput(path, action))
    if (!requested.length) continue
    if (action.exclusive) {
      writes = requested.map(target => writes.find(path => targetsMatch(target, path, scope)) || target)
      exclusive = true
    } else writes = uniquePaths([...writes, ...requested], scope)
  }
  return {
    writes: writes.filter(path => !protectedPaths.some(target => targetsMatch(path, target, scope))),
    protectedPaths,
    exclusive,
  }
}

/** Only a direct file-list operand of a user's write order is an obligation. */
export function requestedFileMutations(text) {
  return fileDirectivePaths(text, {}).writes
}

function contractHash(text, scope) {
  return createHash('sha256').update(JSON.stringify([
    scope?.userId, scope?.sessionId, scope?.jobId, scope?.projectDirectory, String(text || ''),
  ])).digest('hex')
}

function validPaths(values) {
  return Array.isArray(values) && values.length <= MAX_TARGETS
    && values.every((value) => typeof value === 'string'
      && value.length > 0 && value.length <= 4096 && !value.includes('\0')
      && normalizeMutationTarget(value) === value)
}

function restoredFileState(restored, hash, scope, initial, enabled) {
  if (restored?.sourceHash !== hash) return {
    required: enabled ? initial.writes : [], observed: new Set(),
    protectedPaths: initial.protectedPaths, exclusive: enabled && initial.exclusive,
  }
  if (restored.version !== 1 || !validPaths(restored.required) || !validPaths(restored.observed)
    || (restored.protectedPaths !== undefined && !validPaths(restored.protectedPaths))
    || (restored.exclusive !== undefined && typeof restored.exclusive !== 'boolean')
    || restored.observed.some((value) => !restored.required.includes(value))) {
    throw Object.assign(new TypeError('Requested-file evidence checkpoint is invalid.'), {
      code: 'REQUESTED_MUTATION_CONTRACT_INVALID', retryable: false,
    })
  }
  // Legacy checkpoints did not represent explicit exclusions as their own
  // state. Rebuild that part from the authenticated prompt, never a tool log.
  const protectedPaths = restored.protectedPaths ?? initial.protectedPaths
  const required = enabled ? uniquePaths(restored.required.filter(path =>
    !protectedPaths.some(target => targetsMatch(path, target, scope))), scope) : []
  const observed = new Set(required.filter(path => restored.observed.includes(path)))
  return { required, observed, protectedPaths, exclusive: enabled && (restored.exclusive ?? initial.exclusive) }
}

/** Host-owned required-file evidence and explicit exclusions, scoped to a
 * user/session/job/root. Neither comes from a model-supplied tool result. */
export function createRequestedMutationContract({
  text = '', scope = {}, enabled = false, enforceScope = enabled, restored = null, workspaceOutput = () => true,
} = {}) {
  const hash = contractHash(text, scope)
  const directives = value => fileDirectivePaths(value, scope, workspaceOutput)
  const initial = enabled || enforceScope ? directives(text) : { writes: [], protectedPaths: [], exclusive: false }
  const state = restoredFileState(enabled || enforceScope ? restored : null, hash, scope, initial, enabled)
  let { required, observed, protectedPaths, exclusive } = state
  const validate = createRequestedMutationGuard({
    scope, current: () => ({ protectedPaths, exclusive, required }),
  })
  return Object.freeze({
    get requiresConcreteMutationEvidence() { return Boolean(scope.projectDirectory) && exclusive && required.length === 1 },
    missing: () => required.filter((value) => !observed.has(value)),
    satisfied: () => required.every((value) => observed.has(value)),
    validate,
    retargetApprovedWrite(original, approved) {
      if (!original || !approved || exclusive || targetsMatch(original, approved, scope)) return
      if (protectedPaths.some(path => targetsMatch(path, approved, scope))) return
      // A changed destination supersedes one pending operand. It does not
      // certify the new file, or collapse two distinct requested outputs.
      const index = required.findIndex(path => targetsMatch(path, original, scope))
      if (index < 0 || observed.has(required[index]) || required.some(path => targetsMatch(path, approved, scope))) return
      const target = normalizeMutationTarget(approved)
      if (target) required[index] = target
    },
    record(paths) {
      let matched = false
      for (const target of required) {
        if ((paths || []).some((candidate) => targetsMatch(candidate, target, scope))) {
          observed.add(target)
          matched = true
        }
      }
      return matched
    },
    invalidateDeleted(path) {
      for (const target of observed) {
        if (targetsMatch(target, path, scope) || targetIsWithinDirectory(target, path, scope)) {
          observed.delete(target)
        }
      }
    },
    steer(content) {
      if (!enabled && !enforceScope) return
      const update = directives(content)
      // Only a new user's explicit write order can retire an older exclusion.
      // Positive and negative directions in the same message fail closed.
      protectedPaths = uniquePaths([
        ...protectedPaths.filter(path => !update.writes.some(target => targetsMatch(path, target, scope))),
        ...update.protectedPaths,
      ], scope)
      if (!enabled) return
      if (update.exclusive && update.writes.length) exclusive = true
      required = (update.exclusive && update.writes.length
        ? update.writes
        : uniquePaths([...required, ...update.writes], scope))
        .filter(path => !protectedPaths.some(target => targetsMatch(path, target, scope)))
      for (const target of observed) {
        if (!required.includes(target)
          || update.writes.some((path) => targetsMatch(path, target, scope))) observed.delete(target)
      }
    },
    snapshot: () => ({
      version: 1, sourceHash: hash, required: [...required], observed: [...observed],
      protectedPaths: [...protectedPaths], exclusive,
    }),
  })
}
