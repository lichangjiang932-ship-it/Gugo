import { getTodoStatuses } from '../todoTracker.js'
import { fingerprintModelRequest, restoreModelInvocationCheckpoint, snapshotModelResponse } from './modelInvocationCheckpoint.js'
import { projectCompactionMessages } from '../contextCompactionProjection.js'
import { collapseSupersededToolResults, DEFAULT_CONTEXT_WINDOW } from '../contextCompactionMetrics.js'
import { withCanonicalContext } from '../contextCompactionState.js'

const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024
const MAX_CACHED_SUMMARIES = 96
const MAX_RECOVERY_TOOL_NAMES = 256
const PROJECTION_VERSION = 2
const FINGERPRINT = /^[a-f0-9]{64}$/u

function invalid(invocation = null) {
  throw Object.assign(new Error('The context-compaction checkpoint is invalid or has drifted'), {
    code: 'MODEL_REQUEST_CONTEXT_DRIFT', retryable: false, unsafeToReplay: true,
    ...(invocation?.id ? { modelRequestId: invocation.id } : {}),
  })
}

function clone(value) {
  let encoded
  try { encoded = JSON.stringify(value) } catch { invalid() }
  if (!encoded || Buffer.byteLength(encoded) > MAX_CHECKPOINT_BYTES) invalid()
  return JSON.parse(encoded)
}

function freshState() {
  return { version: 1, fingerprint: null, attempt: 0, recipes: [], responses: [], modelInvocation: null, restoredModelInvocation: null }
}

function validToolOrder(names) {
  return Array.isArray(names) && names.length > 1 && names.length <= MAX_RECOVERY_TOOL_NAMES
    && names.every((name) => typeof name === 'string' && /^[A-Za-z0-9_.-]{1,128}$/u.test(name))
    && new Set(names).size === names.length
}

function ownToolName(tool) {
  return tool?.function?.name ?? tool?.name
}

export function restoreCompactionCheckpoint(value, binding = {}) {
  if (value == null) return freshState()
  const state = clone(value)
  if (state.version !== 1 || !FINGERPRINT.test(state.fingerprint || '')
    || !Number.isSafeInteger(state.attempt) || state.attempt < 0 || state.attempt > 2
    || !Array.isArray(state.recipes) || state.recipes.length > 3
    || !Array.isArray(state.responses) || state.responses.length > MAX_CACHED_SUMMARIES
    || (Object.hasOwn(state, 'toolOrder') && !validToolOrder(state.toolOrder))) invalid()
  for (const entry of state.responses) {
    if (!FINGERPRINT.test(entry?.fingerprint || '') || !entry.response || typeof entry.response.content !== 'string') invalid()
  }
  for (const recipe of state.recipes) {
    if (recipe == null) continue
    if (!recipe.meta || typeof recipe.meta.compacted !== 'boolean') invalid()
    if (![undefined, 1, PROJECTION_VERSION].includes(recipe.projectionVersion)) invalid()
    if (recipe.meta.compacted && (!Number.isSafeInteger(recipe.meta.replacedMessageCount)
      || recipe.meta.replacedMessageCount < 1 || recipe.summary?.meta?.compaction !== true
      || typeof recipe.summary.content !== 'string')) invalid()
  }
  state.modelInvocation = restoreModelInvocationCheckpoint(state.modelInvocation, binding)
  state.restoredModelInvocation = state.modelInvocation
  return state
}

export function snapshotCompactionCheckpoint(state) {
  if (!state?.fingerprint) return null
  const snapshot = { ...state }
  delete snapshot.restoredModelInvocation
  return clone(snapshot)
}

export function compactionRequestFingerprint(s, request, iteration = s.iter) {
  return fingerprintModelRequest(request, {
    jobId: s.job?.id, stepId: s.step?.id, iteration,
    modelName: s.job?.modelName, modelProviderId: s.job?.modelProviderId, modelConfigRevision: s.job?.modelConfigRevision,
  })
}

// One live loop only. When the archive was unavailable, the canonical history
// still has the whole prefix. Carry forward only accepted summary text, never
// reasoning, usage or an invocation that could have side effects.
export function createSummaryReuse() {
  const previous = new Map()
  let iteration
  return {
    remember(s, recovery) {
      previous.clear()
      if (recovery?.archivePersisted || !recovery?.semanticSummary?.used) return
      iteration = s.iter
      for (const { fingerprint, response } of s.compactionCheckpoint.responses) {
        if (response.content && !response.toolCalls?.length && !response.budgetFailure) {
          previous.set(fingerprint, response.content)
        }
      }
    },
    lookup(s, request) {
      if (!previous.size || request.requestPurpose !== 'context_summary' || s.iter !== iteration + 1
        || s.restoredModelInvocation || s.compactionCheckpoint.modelInvocation
        || s.compactionCheckpoint.restoredModelInvocation) return null
      const content = previous.get(compactionRequestFingerprint(s, request, iteration))
      return content ? { content, toolCalls: [] } : null
    },
  }
}

export function cachedCompactionResponse(s, request) {
  const key = compactionRequestFingerprint(s, request)
  const entry = s.compactionCheckpoint.responses.find((candidate) => candidate.fingerprint === key)
  return entry ? clone(entry.response) : null
}

export async function cacheCompactionResponse(s, request, response) {
  const state = s.compactionCheckpoint
  const fingerprint = compactionRequestFingerprint(s, request)
  const snapshot = snapshotModelResponse(response)
  // These outputs become untrusted evidence in a new request, never provider
  // transcript history. Opaque signatures are unnecessary in this small cache.
  delete snapshot.providerReplay
  state.responses = [...state.responses.filter((entry) => entry.fingerprint !== fingerprint), { fingerprint, response: snapshot }]
  if (state.responses.length > MAX_CACHED_SUMMARIES) invalid()
  state.modelInvocation = null
  state.restoredModelInvocation = null
  await s.persistTurn({ boundary: 'context-summary-response' })
}

/** A separate invocation slot prevents summary responses being replayed as answers. */
export function compactionInvocationState(s) {
  return Object.create(s, {
    modelInvocation: { get: () => s.compactionCheckpoint.modelInvocation, set: (value) => { s.compactionCheckpoint.modelInvocation = value } },
    restoredModelInvocation: { get: () => s.compactionCheckpoint.restoredModelInvocation, set: (value) => { s.compactionCheckpoint.restoredModelInvocation = value } },
  })
}

export function assertCompactionRequestSettled(s) {
  const invocation = s.compactionCheckpoint?.modelInvocation
  if (invocation?.status !== 'in_flight') return
  throw Object.assign(new Error('The summary request may still have been accepted by its provider. Reconcile that request before continuing; it was not repeated.'), {
    code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', retryable: false, unsafeToReplay: true,
    modelRequestId: invocation.id, requestFingerprint: invocation.fingerprint,
  })
}

export function assertMainRequestSettled(s) {
  const invocation = s.modelInvocation
  if (invocation?.status !== 'in_flight') return
  throw Object.assign(new Error('The main request may still have been accepted by its provider. Reconcile it before starting a summary; neither request was repeated.'), {
    code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', retryable: false, unsafeToReplay: true,
    modelRequestId: invocation.id, requestFingerprint: invocation.fingerprint,
  })
}

function needsRecoveredRequest(invocation, iteration) {
  return invocation && invocation.status !== 'failed'
    && (invocation.iteration >= iteration || invocation.status === 'in_flight'
      || (invocation.status === 'completed' && invocation.usageApplied === false))
}

function inputFingerprint(s, { messages, tools, contextWindow, activeContextTokens, semanticSummary }) {
  return compactionRequestFingerprint(s, {
    messages, tools, parameters: { contextWindow, activeContextTokens, semanticSummary },
  })
}

// A persisted request may already have consumed the call that selected its
// tools. Reconstruct that scope only from current specs and the exact input.
export function matchesPendingToolScope(s, tools) {
  const checkpoint = s.compactionCheckpoint
  if (!checkpoint?.fingerprint || ![s.restoredModelInvocation, checkpoint.restoredModelInvocation]
    .some(invocation => invocation?.iteration === s.iter && needsRecoveredRequest(invocation, s.iter))) return false
  const { contextWindow = DEFAULT_CONTEXT_WINDOW, semanticSummary = 'auto' } = s
  return checkpoint.fingerprint === inputFingerprint(s, {
    messages: s.convo, tools: createCompactionRecoveryCheckpoint(s).restoreToolOrder(tools),
    contextWindow, semanticSummary,
  })
}

function restoreLegacyReadProjection(meta, projected, rolling) {
  const count = meta.rollingToolResultsCompacted
  const superseded = meta.supersededToolResultsCollapsed
  if (!Number.isSafeInteger(count) || count < 1 || superseded === rolling.supersededCount) return rolling.messages
  const candidate = collapseSupersededToolResults(projected, { restoreLegacyFullReads: true, legacyPaths: true })
  if (candidate.compactedCount <= rolling.supersededCount || candidate.compactedCount > count
    || (superseded !== undefined && superseded !== candidate.compactedCount)) return rolling.messages
  if (candidate.compactedCount === count) return candidate.messages
  // Keep any independent budget reductions. The invocation fingerprint must
  // still prove the entire outbound request before reconciliation or replay.
  const messages = rolling.messages.slice()
  for (const index of candidate.supersededIndexes) messages[index] = candidate.messages[index]
  return messages
}

export function createCompactionRecoveryCheckpoint(s) {
  const invalidated = new Set()
  return {
    restoreToolOrder(tools) {
      const savedOrder = s.compactionCheckpoint.toolOrder
      if (!savedOrder || !Array.isArray(tools) || tools.length !== savedOrder.length
        || (!needsRecoveredRequest(s.restoredModelInvocation, s.iter)
          && !needsRecoveredRequest(s.compactionCheckpoint.restoredModelInvocation, s.iter))) return tools
      // A resumed turn can see tools that it just wrote to the conversation's
      // disclosure cache in a different order. Reorder current specs only.
      // Both exact context and model-request fingerprints still apply, so this
      // cannot authorize an absent tool or accept a changed schema or scope.
      const current = new Map(tools.map((tool) => [ownToolName(tool), tool]))
      if (current.size !== tools.length || !savedOrder.every((name) => current.has(name))) return tools
      return savedOrder.map((name) => current.get(name))
    },
    begin(input) {
      if (!s.restoredModelInvocation) assertMainRequestSettled(s)
      // An old unknown slot (or unconsumed manual usage) cannot be discarded
      // merely because a later iteration was persisted beside it.
      if (needsRecoveredRequest(s.restoredModelInvocation, s.iter)
        && s.restoredModelInvocation.iteration !== s.iter) invalid(s.restoredModelInvocation)
      const fingerprint = inputFingerprint(s, input)
      if (s.compactionCheckpoint.fingerprint && s.compactionCheckpoint.fingerprint !== fingerprint) {
        // A known failed live request may be superseded by fresh steering or a
        // bounded wrap-up. Restored/unknown requests still require exact input.
        const main = needsRecoveredRequest(s.restoredModelInvocation, s.iter) ? s.restoredModelInvocation
          : s.modelInvocation?.status === 'in_flight' ? s.modelInvocation : null
        const summary = needsRecoveredRequest(s.compactionCheckpoint.restoredModelInvocation, s.iter)
          ? s.compactionCheckpoint.restoredModelInvocation
          : s.compactionCheckpoint.modelInvocation?.status === 'in_flight' ? s.compactionCheckpoint.modelInvocation : null
        if (main || summary) invalid(main && summary ? null : main ?? summary)
        s.compactionCheckpoint = freshState()
      }
      s.compactionCheckpoint.fingerprint = fingerprint
      const toolOrder = Array.isArray(input.tools) ? input.tools.map(ownToolName) : null
      if (validToolOrder(toolOrder)) s.compactionCheckpoint.toolOrder = toolOrder
      return s.compactionCheckpoint.attempt
    },
    preparationOptions() {
      if (!needsRecoveredRequest(s.restoredModelInvocation, s.iter)
        && s.modelInvocation?.status !== 'in_flight') return {}
      // Legacy checkpoints have no prepared recipe. Reconstruct only a local,
      // mechanical candidate, then let the existing main-request fingerprint
      // fence prove it before replay/reconciliation. New summaries or archive
      // IDs cannot reconstruct the original request and must not be created.
      return { semanticSummary: false, userId: null, sessionId: null, useCurrentProjection: false }
    },
    enterAttempt(attempt) {
      if (s.compactionCheckpoint.attempt !== attempt) {
        if (s.modelInvocation?.status === 'in_flight') invalid()
        s.modelInvocation = null
        s.restoredModelInvocation = null
      }
      s.compactionCheckpoint.attempt = attempt
    },
    restorePrepared(attempt, source, options = {}) {
      const recipe = s.compactionCheckpoint.recipes[attempt]
      if (!recipe) return null
      if (attempt === s.compactionCheckpoint.attempt
        && ['completed', 'not_sent'].includes(s.compactionCheckpoint.restoredModelInvocation?.status)) {
        // A timeout may have produced a mechanical recipe before its unknown
        // summary was manually reconciled. Consume that response in its own
        // stage, including usage, before deciding the final summary again.
        invalidated.add(attempt)
        return null
      }
      const full = recipe.meta.compacted
        ? [...source.filter((message) => message.role === 'system'), recipe.summary,
          ...source.filter((message) => message.role !== 'system').slice(recipe.meta.replacedMessageCount)]
        : source
      // Unversioned recipes skipped draft projection after full compaction.
      // Below the old waterline a zero count means the original receipts were sent.
      const legacy = recipe.projectionVersion === undefined
      const { projected, rollingToolResults } = projectCompactionMessages(full, {
        ...options,
        draftTurn: legacy && recipe.meta.compacted ? undefined : options.draftTurn,
        useCurrentProjection: recipe.projectionVersion === PROJECTION_VERSION,
        rolling: !legacy || recipe.meta.rollingToolResultsCompacted !== 0,
      })
      const messages = legacy && attempt === s.compactionCheckpoint.attempt
        && needsRecoveredRequest(s.restoredModelInvocation, s.iter)
        ? restoreLegacyReadProjection(recipe.meta, projected, rollingToolResults)
        : rollingToolResults.messages
      return withCanonicalContext({ ...recipe.meta, messages }, recipe.meta.archivePersisted ? full : source)
    },
    priorArchive(attempt) {
      const meta = s.compactionCheckpoint.recipes[attempt]?.meta
      return meta?.archiveId ? { id: meta.archiveId, source: meta.compactCheckpointSource } : null
    },
    async savePrepared(attempt, prepared) {
      if (s.compactionCheckpoint.recipes[attempt] && !invalidated.has(attempt)) return
      const { messages, ...meta } = prepared
      const summary = prepared.compacted ? messages.find((message) => message?.meta?.compactCheckpointSource?.sha256 === prepared.compactCheckpointSource?.sha256) : null
      if (prepared.compacted && !summary) invalid()
      const projectionVersion = needsRecoveredRequest(s.restoredModelInvocation, s.iter)
        || s.modelInvocation?.status === 'in_flight' ? 1 : PROJECTION_VERSION
      s.compactionCheckpoint.recipes[attempt] = { projectionVersion, meta, ...(summary ? { summary } : {}) }
      // Ordinary short requests already persist this tiny recipe at the model
      // write-ahead fence; only real compaction needs an additional boundary.
      if (prepared.compacted || prepared.attemptedCompaction) await s.persistTurn({ boundary: 'context-compaction-prepared' })
    },
  }
}

export const CHECKPOINT_FLUSH_ERROR_CODE = 'CHECKPOINT_FLUSH_FAILED'

const CHECKPOINT_FLUSH_ERROR_MESSAGE = 'Checkpoint flush failed before side effect'

export class CheckpointFlushError extends Error {
  constructor(message = CHECKPOINT_FLUSH_ERROR_MESSAGE, { cause, meta } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'CheckpointFlushError'
    this.code = CHECKPOINT_FLUSH_ERROR_CODE
    this.retryable = true
    if (meta !== undefined) this.meta = meta
  }
}

function assertSaveCheckpoint(saveCheckpoint) {
  if (saveCheckpoint != null && typeof saveCheckpoint !== 'function') {
    throw new TypeError('saveCheckpoint must be a function, null, or undefined')
  }
}

function assertStateFactory(stateFactory) {
  if (stateFactory != null && typeof stateFactory !== 'function') {
    throw new TypeError('stateFactory must be a function, null, or undefined')
  }
}

function assertMeta(meta) {
  if (meta != null && (typeof meta !== 'object' || Array.isArray(meta))) {
    throw new TypeError('checkpoint meta must be an object, null, or undefined')
  }
}

function assertWriteSequence(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('initialWriteSequence must be a non-negative safe integer')
  }
}

function mergeMeta(baseMeta, flushMeta) {
  assertMeta(baseMeta)
  assertMeta(flushMeta)
  if (baseMeta == null) return flushMeta ?? undefined
  if (flushMeta == null) return baseMeta
  return { ...baseMeta, ...flushMeta }
}

function checkpointError(cause, meta) {
  if (cause instanceof CheckpointFlushError) return cause
  return new CheckpointFlushError(CHECKPOINT_FLUSH_ERROR_MESSAGE, { cause, meta })
}

async function resolveState({ state, hasState, stateFactory, meta }) {
  if (hasState) return state
  return stateFactory == null ? undefined : stateFactory(meta)
}

/**
 * Flush a single checkpoint before a model or tool side effect. When no
 * checkpoint store is configured this is intentionally a no-op, preserving
 * lightweight embedded and test callers.
 */
export async function flushCheckpoint(options = {}) {
  if (options == null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('checkpoint flush options must be an object')
  }

  const {
    saveCheckpoint = null,
    state,
    stateFactory = null,
    meta,
  } = options
  assertSaveCheckpoint(saveCheckpoint)
  assertStateFactory(stateFactory)
  assertMeta(meta)

  if (saveCheckpoint == null) return undefined

  try {
    const checkpointState = await resolveState({
      state,
      hasState: Object.hasOwn(options, 'state'),
      stateFactory,
      meta,
    })
    const saved = await saveCheckpoint(checkpointState, meta)
    if (saved === false || saved === null) {
      throw new CheckpointFlushError(CHECKPOINT_FLUSH_ERROR_MESSAGE, { meta })
    }
    return saved
  } catch (cause) {
    throw checkpointError(cause, meta)
  }
}

/**
 * Build a reusable fail-closed barrier. Every call takes a fresh state
 * snapshot and waits for it to persist before the caller may perform its
 * side effect.
 */
export function createCheckpointBarrier({
  saveCheckpoint = null,
  stateFactory = null,
  meta: baseMeta,
  initialWriteSequence = 0,
} = {}) {
  assertSaveCheckpoint(saveCheckpoint)
  assertStateFactory(stateFactory)
  assertMeta(baseMeta)
  assertWriteSequence(initialWriteSequence)

  const enabled = saveCheckpoint != null
  let latestWriteSequence = initialWriteSequence

  const flush = async (overrides = {}) => {
    if (overrides == null || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new TypeError('checkpoint flush overrides must be an object')
    }

    const overrideFactory = Object.hasOwn(overrides, 'stateFactory')
      ? overrides.stateFactory
      : stateFactory
    const mergedMeta = mergeMeta(baseMeta, overrides.meta)
    const meta = enabled ? { ...(mergedMeta || {}) } : mergedMeta
    if (enabled) {
      Object.defineProperty(meta, 'checkpointWriteSequence', {
        value: ++latestWriteSequence,
        enumerable: false,
        configurable: false,
        writable: false,
      })
    }
    const options = {
      saveCheckpoint,
      stateFactory: overrideFactory,
      meta,
    }
    if (Object.hasOwn(overrides, 'state')) options.state = overrides.state

    return flushCheckpoint(options)
  }

  return Object.freeze({
    enabled,
    flush,
    beforeSideEffect: flush,
    get latestWriteSequence() {
      return latestWriteSequence
    },
  })
}

export function snapshotActiveCompactionState(s) {
  const pendingMutations = s?.pendingMutationTargets instanceof Set ? [...s.pendingMutationTargets] : []
  const pendingDeletions = s?.pendingDeletionTargets instanceof Set ? [...s.pendingDeletionTargets] : []
  const repairRequired = s.taskWork?.pending() ? s.taskWork.blocker() : ''
  let todos = s.taskWork?.todos()
  if (todos == null && s.recoverySessionId) {
    const statuses = getTodoStatuses(s.recoverySessionId)
    if (statuses.size) todos = [...statuses].map(([content, status]) => ({ content, status }))
  }
  // Old in-flight requests predate this projection. Rebuilding them with an
  // extra message would change the fingerprint before reconciliation.
  const legacyRequest = s.restoredModelInvocation && !s.restoredState?.completionGuards?.taskProgress
  const work = legacyRequest ? null : s.taskWork?.project({
    // Reconstruct the exact pre-hint request when resuming older invocations.
    suggestTests: !s.restoredModelInvocation || Boolean(s.restoredState?.completionGuards?.taskProgress?.search),
    missing: s.requestedMutationContract?.missing() || [],
    unverified: [...pendingMutations, ...pendingDeletions],
    changed: s.progressState?.changedFiles,
    count: s.progressState?.completedCallIds.size || 0,
  })
  if (!pendingMutations.length && !pendingDeletions.length && !repairRequired && !todos && !work?.toolResults) return null
  const legacyBrief = Boolean(s.restoredModelInvocation && !Object.hasOwn(s.restoredState?.completionGuards?.taskProgress || {}, 'delegation'))
  return { pendingMutations, pendingDeletions, repairRequired, todos, work, legacyBrief }
}
