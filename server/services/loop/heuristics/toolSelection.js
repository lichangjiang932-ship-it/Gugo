import { CONNECTOR_TOOL_SPECS } from '../../../utils/connectorToolSpecs.js'
import { allowedArtifactTools, isFileArtifactTool } from '../../artifactIntent.js'
import { getBuiltinSpec, listBuiltinSpecs } from '../../../utils/toolSchemaCatalog.js'
import { hasEffectiveReadOnlyBoundary, isArtifactOnlyRequest, selectChatToolSpecs } from '../../chatToolSelection.js'
import { hasConfiguredLspProvider } from '../../lspServiceBinding.js'

export const SERVER_TOOL_SPECS = [...listBuiltinSpecs(), ...CONNECTOR_TOOL_SPECS].filter(Boolean)

const CONTINUATION_FOLLOWUP_PROMPT = /^(?:继续|重试|接着|再来|继续完成|继续做|重新生成|continue|resume|retry|go\s+on|keep\s+going|try\s+again)(?:[。！!？?,.，、\s]*(?:吧|呢|啊|一下|刚才的|上面的|上一个|未完成的|please)?)?[。！!？?,.，、\s]*$/iu

export function selectJobToolSpecs({
  prompt = '', userPrompt = prompt, previousUserPrompt = '', priorArtifacts = [], priorArtifactTypes = [],
  hasExplicitManagedArtifactReference = false, skillId = undefined, specs = SERVER_TOOL_SPECS, origin = '',
  intentMode = 'auto', loopPolicyMode = 'guided', historicalToolNames = [], userId = null,
  metadataResolver = undefined, onDecision = null,
} = {}) {
  const sourceSpecs = (Array.isArray(specs) ? specs : []).filter((spec) => spec?.function?.name !== 'lsp' || hasConfiguredLspProvider())
  const deliveryControlSpec = origin === 'chat' ? getBuiltinSpec('set_deliverables') : null
  const routedSpecs = deliveryControlSpec && !sourceSpecs.some((spec) => spec?.function?.name === 'set_deliverables')
    ? [...sourceSpecs, deliveryControlSpec]
    : sourceSpecs
  const readOnly = origin === 'chat' && hasEffectiveReadOnlyBoundary(userPrompt, previousUserPrompt)
  const allowed = allowedArtifactTools(userPrompt, {
    skillId, priorArtifacts, priorArtifactTypes, hasExplicitManagedArtifactReference, intentMode,
    readOnly,
  })
  if (allowed.size === 0 && !readOnly && previousUserPrompt
    && CONTINUATION_FOLLOWUP_PROMPT.test(String(userPrompt || '').trim())) {
    for (const toolName of allowedArtifactTools(previousUserPrompt, { intentMode, readOnly })) {
      allowed.add(toolName)
    }
  }
  const artifactFiltered = routedSpecs.filter((spec) => {
    const name = spec?.function?.name
    if (!name || (name === 'set_deliverables' && origin !== 'chat')) return false
    return !isFileArtifactTool(name) || allowed.has(name)
  })
  const artifactSelectedNames = new Set(artifactFiltered.map((spec) => spec?.function?.name).filter(Boolean))
  const artifactExcludedTools = routedSpecs
    .map((spec) => String(spec?.function?.name || '').trim())
    .filter((name) => name && !artifactSelectedNames.has(name))
    .map((name) => ({ name, stage: 'artifact_contract', reason: name === 'set_deliverables' ? 'turn_artifact_control_not_available' : 'artifact_contract_not_requested' }))

  if (origin === 'chat') {
    let chatDecision = null
    const selected = selectChatToolSpecs({
      prompt, userPrompt, previousUserPrompt, specs: artifactFiltered, intentMode, loopPolicyMode, historicalToolNames,
      executionRequired: allowed.size > 0 && !isArtifactOnlyRequest(userPrompt),
      userId, ...(metadataResolver ? { metadataResolver } : {}), onDecision: (decision) => { chatDecision = decision },
    })
    if (typeof onDecision === 'function') {
      try {
        onDecision({
          ...(chatDecision || {}),
          excludedTools: [...artifactExcludedTools, ...(Array.isArray(chatDecision?.excludedTools) ? chatDecision.excludedTools : [])].slice(0, 256),
        })
      } catch { /* advisory diagnostics */ }
    }
    return selected
  }
  if (typeof onDecision === 'function') {
    try {
      onDecision({
        version: 1, capabilityMode: 'job', intentToolNames: [],
        eligibleToolNames: routedSpecs.map((spec) => spec?.function?.name).filter(Boolean).sort().slice(0, 256),
        selectedToolNames: artifactFiltered.map((spec) => spec?.function?.name).filter(Boolean).sort().slice(0, 256),
        excludedTools: artifactExcludedTools.slice(0, 256),
      })
    } catch { /* advisory diagnostics */ }
  }
  return artifactFiltered
}

export { localArtifactCandidates, localArtifactPublicationKey, resolveLocalArtifactSource } from '../../../utils/localArtifactSource.js'

export const selectToolSpecs = selectJobToolSpecs
