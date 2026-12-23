import { assertBuiltinToolDispatch } from '../../utils/toolDispatchContract.js'
import { userMessageText } from './runtimeState.js'
import { createLoopExecutionScope } from './executionScope.js'
import { unionDisclosedToolNames } from '../../utils/disclosedToolNames.js'
import { normalizeTurnLocale } from '../../../shared/turnLocale.js'
import { hasNativeWebSearch } from '../../utils/nativeWebSearch.js'
import { isToolFreeResponseRequest } from '../../utils/executionIntent.js'
import { applyServerToolsConfig } from '../turnToolsConfig.js'
import { allowedArtifactTools, findAdjacentDeliveredArtifacts, findContinuableArtifactTargets, findExplicitlyReferencedDeliveredArtifacts, isArtifactRevisionRequest, isExplicitCodeSnippetRequest, isFileArtifactTool, parseSkillIdFromPrompt, resolveArtifactDeliveryTargets, resolveArtifactRevisionMode } from '../artifactIntent.js'
import { hasEffectiveReadOnlyBoundary, isStandaloneWebpageRequest, isWebLookupRequest } from '../chatToolSelection.js'
import { DEFAULT_MODEL_PHASE_HEARTBEAT_MS } from '../modelPhaseHeartbeat.js'
import { resolveSideEffectExecutionLedgerContract } from '../../utils/sideEffectLedgerContract.js'
import { MANAGED_ATTACHMENT_MARKER, normalizeLoopPolicyMode } from './heuristics/constants.js'
import { SERVER_TOOL_SPECS, selectJobToolSpecs } from './heuristics/toolSelection.js'
import { executeServerTool } from './heuristics/toolExecutor.js'
import { createLoopEvents } from './context.js'
import { createArtifactReplacementGuard } from './guards.js'
import { STATUS_INQUIRY_PROMPT, isTaskContinuation, latestPriorTurnOutcome } from './runtimeState.js'

const CONTINUATION_FOLLOWUP_PROMPT = /^(?:继续|重试|接着|再来|继续完成|继续做|重新生成|continue|resume|retry|go\s+on|keep\s+going|try\s+again)(?:[。！!？?,.，、\s]*(?:吧|呢|啊|一下|刚才的|上面的|上一个|未完成的|please)?)?[。！!？?,.，、\s]*$/iu

function bindRuntimeInputs(s) {
  const { MAX_ITERS } = s.d
  ;({ job: s.job, step: s.step, messages: s.messages, signal: s.signal } = s.context.input)
  s.executionScope = createLoopExecutionScope({ job: s.job, step: s.step })
  s.locale = normalizeTurnLocale(s.job?.locale)
  ;({ run: s.runModel, reconcileRequest: s.reconcileModelRequest = null, compactionArchivePort: s.compactionArchivePort = null, contextWindow: s.contextWindow, onPhase: s.onModelPhase = null, onDelta: s.onModelDelta = null, onReasoningDelta: s.onReasoningDelta = null } = s.context.model)
  ;({ specs: s.toolSpecs, fallbackSpecs: s.fallbackToolSpecs, config: s.toolsConfig = null, resolutionDecision: s.toolResolutionDecision = null, onProgress: s.onProgress = null, onCall: s.onToolCall = null, onStarted: s.onToolStarted = null, onCompleted: s.onToolCompleted = null } = s.context.tools)
  s.executeTool = s.context.tools.execute === undefined ? executeServerTool : s.context.tools.execute
  s.toolDispatch = s.context.tools.dispatch || null
  if (s.executeTool === executeServerTool) assertBuiltinToolDispatch(s.toolDispatch)
  s.sideEffectLedger = resolveSideEffectExecutionLedgerContract({
    configuredLedger: s.context.tools.sideEffectLedger,
    usesDefaultExecutor: s.context.tools.execute === undefined,
    getDefaultLedger: s.context.runtime?.getDefaultLedger,
  })
  s.enableToolHooks = s.context.tools.enableHooks === undefined ? true : s.context.tools.enableHooks
  s.toolRetryMaxAttempts = s.context.tools.retryMaxAttempts === undefined ? 3 : s.context.tools.retryMaxAttempts
  s.toolRetryBaseDelayMs = s.context.tools.retryBaseDelayMs === undefined ? 120 : s.context.tools.retryBaseDelayMs
  ;({ onPending: s.onApprovalPending = null, onResolved: s.onApprovalResolved = null, sessionId: s.approvalSessionId = null, mode: s.approvalMode = null, context: s.approvalContext = null, principal: s.approvalPrincipal = null } = s.context.approvals)
  s.approvalOrigin = s.context.approvals.origin === undefined ? 'job' : s.context.approvals.origin
  s.requestToolApproval = s.context.approvals.request === undefined
    ? s.context.runtime.services.approvals.requestApproval
    : s.context.approvals.request
  ;({ claim: s.claimSteering = null, acknowledge: s.acknowledgeSteering = null, release: s.releaseSteering = null, beforeFinalCompletion: s.beforeFinalCompletion = null } = s.context.steering)
  ;({ load: s.loadCheckpoint = null, save: s.saveCheckpoint = null } = s.context.checkpoint)
  s.skillId = s.context.artifact.skillId
  s.runtimeBudget = s.context.limits.runtimeBudget ?? null
  s.executionGuardMode = s.context.limits.executionGuardMode ?? 'standard'
  s.intentMode = s.context.limits.intentMode ?? 'auto'
  s.loopPolicyMode = normalizeLoopPolicyMode(s.context.limits.loopPolicyMode)
  s.modelHeartbeatIntervalMs = s.context.model.heartbeatIntervalMs ?? DEFAULT_MODEL_PHASE_HEARTBEAT_MS
  s.maxIters = s.context.limits.maxIterations ?? MAX_ITERS
  s.activeLoopEvents = s.context.events || createLoopEvents()
}

// A tool, once shown in a conversation, stays shown for the rest of it.
//
// The selection is made from the current message, so it moves: measured over 91
// consecutive requests in one install the tool set swung between 4 and 21 and
// back, changing 15 times. Tools sit first in the provider's cache hierarchy
// (tools → system → messages), so every swing re-billed the system prompt and
// the entire transcript behind it — 316k of that install's 481k re-billed
// tokens. A set that only grows settles after the opening turns and then stops
// moving the prefix.
//
// The union is taken onto the selector's own output rather than rebuilt from the
// catalog, because the selector also adds turn-owned control tools that are not
// in the catalog and must survive. Previously-disclosed tools are resolved
// against the catalog, so one the reader has switched off has no spec to come
// back to and simply disappears.
//
// Artifact generators are exempt. The selector narrows them to the format this
// turn asked for, and that narrowing is a delivery guard rather than a size
// optimisation: the visible list is the execution allow-list, so a generator
// carried over from an earlier turn would become runnable again.
function collectHistoricalSessionToolNames(messages, disclosed) {
  const names = new Set(disclosed)
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue
    for (const call of message.tool_calls) {
      const name = String(call?.function?.name || call?.name || '').trim()
      if (name) names.add(name)
    }
  }
  return [...names].sort()
}

function applyDisclosedToolUnion({ selectedToolSpecs, toolCatalog, scope, store, disclosed, isFileArtifactTool, readOnly, getToolMetadata }) {
  if (!store || selectedToolSpecs.length === 0) return selectedToolSpecs
  const nameOf = (spec) => String(spec?.function?.name || '').trim()
  const unionEligible = (name) => Boolean(name) && !isFileArtifactTool(name)
  const previouslyDisclosed = disclosed.filter(unionEligible)
  const merged = unionDisclosedToolNames({
    disclosed: previouslyDisclosed,
    selected: selectedToolSpecs.map(nameOf).filter(unionEligible),
  })
  const wanted = new Set(merged)
  const byName = new Map()
  for (const spec of selectedToolSpecs) byName.set(nameOf(spec), spec)
  for (const spec of toolCatalog) {
    const name = nameOf(spec)
    if (!name || !wanted.has(name) || byName.has(name)) continue
    if (readOnly) {
      try { if (getToolMetadata(name, { userId: scope.userId }).isReadOnly !== true) continue } catch { continue }
    }
    byName.set(name, spec)
  }
  store.write({ ...scope, names: merged })
  // Preserve previously-disclosed tools at the front in their established order
  // and append newly disclosed tools after them to keep prompt tool prefixes stable.
  const priorRank = new Map(previouslyDisclosed.map((name, index) => [name, index]))
  return [...byName.values()]
    .filter((spec) => nameOf(spec))
    .sort((left, right) => {
      const leftName = nameOf(left)
      const rightName = nameOf(right)
      const leftPrior = priorRank.has(leftName)
      const rightPrior = priorRank.has(rightName)
      if (leftPrior !== rightPrior) return leftPrior ? -1 : 1
      if (leftPrior && rightPrior) return priorRank.get(leftName) - priorRank.get(rightName)
      return leftName.localeCompare(rightName, 'en')
    })
}

function resolveSubstantivePreviousUserPrompt(messages, currentUserIndex, statusInquiryPrompt) {
  if (!Array.isArray(messages) || currentUserIndex <= 0) return { message: null, text: '' }
  const priorUsers = []
  for (let index = currentUserIndex - 1; index >= 0 && priorUsers.length < 4; index -= 1) {
    if (messages[index]?.role !== 'user') continue
    const text = userMessageText(messages[index]?.content).trim()
    if (text) priorUsers.push({ message: messages[index], text })
  }
  if (priorUsers.length === 0) return { message: null, text: '' }
  const transparentFollowUp = /^(?:继续(?:执行|处理|修改|完成|做|下去)?|接着做|重来|重写|不够好|不行|再改一?下|再改改|continue|resume|proceed|try\s+again)[.!?\u3002\uff01\uff1f\s]*$/iu
  for (const candidate of priorUsers) {
    if (!statusInquiryPrompt.test(candidate.text) && !transparentFollowUp.test(candidate.text) && !isTaskContinuation(candidate.text)) {
      return candidate
    }
  }
  return priorUsers[0]
}

const isSearch = spec => spec?.function?.name === 'web_search'
const isDiscovery = spec => spec?.function?.name === 'search_tools'

function prepareWebSearch(s) {
  if (s.executeTool !== executeServerTool || s.job?.origin !== 'chat' || !s.job.userId) return
  const catalog = Array.isArray(s.toolSpecs) ? s.toolSpecs : SERVER_TOOL_SPECS
  if (!catalog.some(isSearch) && !s.eligibleFallbackToolSpecs.some(isSearch)) return
  const allowed = s.approvalMode !== 'plan' && !s.toolsConfig?.disabled?.includes('web_search')
    && !isToolFreeResponseRequest(s.artifactAuthorizationText)
  let ready = false
  if (allowed) {
    try { ready = s.toolDispatch.isWebSearchReady({ userId: s.job.userId }) }
    catch { /* An unreadable configuration cannot supply an external fallback. */ }
  }
  if (!ready) {
    s.toolSpecs = catalog.filter(spec => !isSearch(spec))
    s.eligibleFallbackToolSpecs = s.eligibleFallbackToolSpecs.filter(spec => !isSearch(spec))
  }
  if (!allowed || !catalog.some(isSearch)) return
  const native = !s.signal?.aborted && hasNativeWebSearch(s.job.nativeWebSearch, s.job)
  // Unknown endpoints may provide their own search. Never advertise it as
  // present or require an API key just to read an authorized source URL.
  if (!native && (ready || !isWebLookupRequest(s.artifactAuthorizationText))) return
  const guidance = [
    'For authorized public lookups, use native web search first only if actually available in this request. Respect offline requests. Cite only retrieved sources and disclose if live verification was unavailable.',
  ]
  if (ready && s.eligibleFallbackToolSpecs.some(isSearch) && catalog.some(isDiscovery)
    && !s.toolsConfig?.disabled?.includes('search_tools')) {
    s.toolSpecs = catalog.filter(spec => !isSearch(spec))
    guidance.push('Only if native search is unavailable or insufficient, use search_tools with select:web_search to load the external API fallback. Never retry a denial through another provider.')
  }
  const messages = Array.isArray(s.messages) ? [...s.messages] : []
  let insertAt = 0
  while (messages[insertAt]?.role === 'system') insertAt += 1
  messages.splice(insertAt, 0, { role: 'system', content: guidance.join(' ') })
  s.messages = messages
}

export async function initializeInputs(s) {
  bindRuntimeInputs(s)
  const explicitAllowlist = Object.hasOwn(s.toolsConfig || {}, 'allowed')
  if (explicitAllowlist) s.toolSpecs = applyServerToolsConfig(s.toolSpecs ?? SERVER_TOOL_SPECS, s.toolsConfig)
  s.eligibleFallbackToolSpecs = Array.isArray(s.fallbackToolSpecs)
      ? s.fallbackToolSpecs
      : Array.isArray(s.toolSpecs)
        ? s.toolSpecs
        : SERVER_TOOL_SPECS
  if (explicitAllowlist) s.eligibleFallbackToolSpecs = applyServerToolsConfig(s.eligibleFallbackToolSpecs, s.toolsConfig)
  s.currentUserMessage = (Array.isArray(s.messages) ? s.messages : [])
      .findLast((message) => message?.role === 'user')
  s.currentUserText = userMessageText(s.currentUserMessage?.content)
  s.artifactAuthorizationText = userMessageText(s.job?.userPrompt)
      || s.currentUserText || userMessageText(s.job?.prompt)
  prepareWebSearch(s)
  s.currentUserIndex = Array.isArray(s.messages) ? s.messages.lastIndexOf(s.currentUserMessage) : -1
  const resolvedPreviousUser = resolveSubstantivePreviousUserPrompt(
    s.messages,
    s.currentUserIndex,
    STATUS_INQUIRY_PROMPT,
  )
  s.previousUserMessage = resolvedPreviousUser.message
  s.previousUserPrompt = userMessageText(s.job?.previousUserPrompt)
      || resolvedPreviousUser.text
  s.intentText = [
      s.job?.prompt || '',
      s.currentUserText,
    ].join('\n')
  s.hasManagedAttachments = s.job?.hasManagedAttachments === true
      || (Array.isArray(s.job?.managedAttachments) && s.job.managedAttachments.length > 0)
      || MANAGED_ATTACHMENT_MARKER.test(s.intentText)
  s.explicitSkillId = s.skillId
      || parseSkillIdFromPrompt(s.currentUserText)
      || parseSkillIdFromPrompt(s.job?.prompt || '')
  s.priorTurnOutcome = latestPriorTurnOutcome(s.messages)
  s.isPriorOutcomeStatusInquiry = Boolean(s.priorTurnOutcome)
      && STATUS_INQUIRY_PROMPT.test(s.artifactAuthorizationText.trim())
  s.adjacentArtifacts = findAdjacentDeliveredArtifacts(s.messages)
  s.continuableArtifacts = findContinuableArtifactTargets(
      s.messages,
      s.artifactAuthorizationText,
    )
  s.explicitlyReferencedArtifacts = findExplicitlyReferencedDeliveredArtifacts(
      s.messages,
      s.artifactAuthorizationText,
    )
  s.discoveredPriorArtifacts = s.explicitlyReferencedArtifacts.length > 0
      ? s.explicitlyReferencedArtifacts
      : s.adjacentArtifacts.length > 0
        ? s.adjacentArtifacts
        : s.continuableArtifacts
  const explicitReadOnlyBoundary = typeof hasEffectiveReadOnlyBoundary === 'function'
    && hasEffectiveReadOnlyBoundary(s.artifactAuthorizationText, s.previousUserPrompt)
  const artifactIntentConstraints = { intentMode: s.intentMode, readOnly: explicitReadOnlyBoundary }
  s.artifactDelivery = resolveArtifactDeliveryTargets(s.artifactAuthorizationText, {
      ...artifactIntentConstraints,
      priorArtifacts: s.discoveredPriorArtifacts,
      priorArtifactTypes: [...new Set(s.discoveredPriorArtifacts.map((artifact) => artifact.type))],
      hasExplicitManagedArtifactReference: s.explicitlyReferencedArtifacts.length > 0,
      skillId: s.explicitSkillId || s.skillId,
    })
  s.patchOnlyWorkspaceIntent = s.artifactDelivery.intent === 'patch_intent'
  s.independentImageCreationRequested = s.artifactDelivery.managedArtifactTypes.includes('image')
  s.localArtifactPublicationAllowed = !['workspace_file', 'mixed'].includes(s.artifactDelivery.target)
  s.workspaceArtifactTypes = new Set(s.artifactDelivery.workspaceArtifactTypes)
  s.priorArtifacts = s.discoveredPriorArtifacts.filter((artifact) => !s.workspaceArtifactTypes.has(artifact.type))
  s.priorArtifactTypes = [...new Set(s.priorArtifacts.map((artifact) => artifact.type))]
  s.requestedArtifactRevisionMode = resolveArtifactRevisionMode(s.artifactAuthorizationText)
  s.artifactRevisionMode = s.priorArtifacts.length > 0
      ? s.requestedArtifactRevisionMode
      : 'unspecified'
  s.artifactReplacementGuard = createArtifactReplacementGuard({
      revisionMode: s.artifactRevisionMode,
      priorArtifacts: s.priorArtifacts,
    })
  s.normalizeArtifactReplacementCall = s.artifactReplacementGuard.normalizeCall
  s.artifactReplacementValidationError = s.artifactReplacementGuard.validate
  s.exactWorkspaceTargetPaths = s.artifactDelivery.localFileTargets
      .map((target) => String(target?.path || '').trim())
      .filter(Boolean)
  s.exactWorkspaceTargetConstraint = s.requestedArtifactRevisionMode === 'replace_original'
      && ['workspace_file', 'mixed'].includes(s.artifactDelivery.target)
      && s.exactWorkspaceTargetPaths.length > 0
  s.codeSnippetRequested = isExplicitCodeSnippetRequest(s.artifactAuthorizationText)
  s.artifactIntentOptions = {
      ...artifactIntentConstraints,
      skillId: s.explicitSkillId || s.skillId,
      priorArtifacts: s.priorArtifacts,
      priorArtifactTypes: s.priorArtifactTypes,
      hasExplicitManagedArtifactReference: s.explicitlyReferencedArtifacts.length > 0,
    }
  s.explicitArtifactTools = allowedArtifactTools(s.artifactAuthorizationText, {
      ...artifactIntentConstraints,
      skillId: s.explicitSkillId || s.skillId,
    })
  s.authorizedArtifactTools = allowedArtifactTools(s.artifactAuthorizationText, s.artifactIntentOptions)
  if (!explicitReadOnlyBoundary && s.explicitArtifactTools.size === 0 && s.priorArtifacts.length === 0
    && s.previousUserPrompt && CONTINUATION_FOLLOWUP_PROMPT.test(s.artifactAuthorizationText.trim())) {
    for (const toolName of allowedArtifactTools(s.previousUserPrompt, artifactIntentConstraints)) {
      s.authorizedArtifactTools.add(toolName)
    }
  }
  s.inheritsAdjacentArtifact = s.explicitArtifactTools.size === 0
      && s.authorizedArtifactTools.size > 0
  s.revisesAdjacentArtifact = s.priorArtifacts.length > 0
      && s.authorizedArtifactTools.size > 0
      && (s.inheritsAdjacentArtifact
        || s.artifactRevisionMode !== 'unspecified'
        || isArtifactRevisionRequest(s.artifactAuthorizationText, { hasPriorArtifact: true }))
  s.artifactDeliveryStep = !['plan', 'verify', 'finalize'].includes(String(s.step?.kind || ''))
  s.stepArtifactTools = s.artifactDeliveryStep ? s.authorizedArtifactTools : new Set()
  selectInitialTools(s, { explicitAllowlist, explicitReadOnlyBoundary })
  s.restored = typeof s.loadCheckpoint === 'function' ? await s.loadCheckpoint() : null
  return { kind: 'next' }
}

function selectInitialTools(s, { explicitAllowlist, explicitReadOnlyBoundary }) {
  s.chatToolSelectionDecision = null
  const toolCatalog = Array.isArray(s.toolSpecs) ? s.toolSpecs : SERVER_TOOL_SPECS
  const disclosureScope = { userId: s.job?.userId || null, sessionId: s.job?.sessionId || null }
  const store = disclosureScope.userId && disclosureScope.sessionId && s.context.runtime.sessionToolDisclosures
  const disclosed = store ? store.read(disclosureScope) : []
  const historicalToolNames = s.loopPolicyMode === 'light'
    ? collectHistoricalSessionToolNames(s.messages, disclosed)
    : []
  s.selectedToolSpecs = selectJobToolSpecs({
      prompt: s.intentText,
      userPrompt: s.artifactAuthorizationText,
      previousUserPrompt: s.previousUserPrompt,
      priorArtifacts: s.priorArtifacts,
      priorArtifactTypes: s.priorArtifactTypes,
      hasExplicitManagedArtifactReference: s.explicitlyReferencedArtifacts.length > 0,
      skillId: s.explicitSkillId || s.skillId,
      specs: toolCatalog,
      origin: s.job?.origin,
      intentMode: s.intentMode,
      loopPolicyMode: s.loopPolicyMode,
      historicalToolNames,
      userId: s.job?.userId || null,
      onDecision: (decision) => { s.chatToolSelectionDecision = decision },
    })
  s.selectedToolSpecs = applyDisclosedToolUnion({
    selectedToolSpecs: s.selectedToolSpecs,
    // Keep prior disclosures for future work without reattaching the previous
    // project's file tools to a self-contained page generation request.
    toolCatalog: !s.hasManagedAttachments && s.explicitArtifactTools.has('create_html_app')
      && isStandaloneWebpageRequest(s.artifactAuthorizationText) ? s.selectedToolSpecs : toolCatalog,
    scope: disclosureScope,
    store,
    disclosed,
    isFileArtifactTool,
    readOnly: s.intentMode === 'answer'
      || s.approvalMode === 'plan'
      || explicitReadOnlyBoundary
      || (s.loopPolicyMode !== 'light' && s.chatToolSelectionDecision?.capabilityMode === 'answer'),
    getToolMetadata: s.d.getToolMetadata,
  })
  if (explicitAllowlist) s.selectedToolSpecs = applyServerToolsConfig(s.selectedToolSpecs, s.toolsConfig)
}
