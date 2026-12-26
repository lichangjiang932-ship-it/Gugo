import { createHash } from 'node:crypto'
import { resolveArtifactDeliveryTargets as resolveSharedArtifactDeliveryTargets } from '../../../shared/artifactIntent.js'
import { PRESENTATION_PROMPT_POLICY, PRESENTATION_VISUAL_POLICY } from '../../../shared/presentationPromptPolicy.js'
import { WEBPAGE_PROMPT_POLICY, WEBPAGE_VISUAL_POLICY } from '../../../shared/webpagePromptPolicy.js'
import { hasEffectiveReadOnlyBoundary } from '../chatToolSelection.js'

export const PRESENTATION_RUNTIME_PROMPT_MARKER = '[PRESENTATION AUTHORING CONTRACT]'
export const PRESENTATION_RUNTIME_PROMPT = [PRESENTATION_RUNTIME_PROMPT_MARKER, PRESENTATION_PROMPT_POLICY, PRESENTATION_VISUAL_POLICY].join('\n\n')
export const WEBPAGE_RUNTIME_PROMPT = [WEBPAGE_PROMPT_POLICY, WEBPAGE_VISUAL_POLICY].join('\n\n')

const LEGACY_HOST_POLICY_HASHES = new Set([
  'e407b37a30228afe96c3fc2ec4c05c710f00640709fac0f122b00ec833523295',
  'd9542735bc22dca2ce627d07e1764499d5cc81572a4795bccc4ac85af0bec566',
  '5c313b0224fcda3f5f3015611d58b565e44feace4083c7eca95b817ade0c73ee',
  '558386f4b8d3ef840905c0c8c3e1e6cbb9e4675ffc5dbd4d7eadd184ce1a1e28',
])

function isOwnedPresentationPrompt(message) {
  if (message?.role !== 'system' || typeof message.content !== 'string') return false
  if (message.content === PRESENTATION_RUNTIME_PROMPT) return true
  return message.content.startsWith(`${PRESENTATION_RUNTIME_PROMPT_MARKER}\n\n`)
    && LEGACY_HOST_POLICY_HASHES.has(createHash('sha256').update(message.content).digest('hex'))
}

export function replacePresentationPromptContext(messages = [], { enabled = false } = {}) {
  const source = Array.isArray(messages) ? messages : []
  const ownedIndexes = []
  const policyAlreadyLoaded = source.some((message, index) => {
    if (isOwnedPresentationPrompt(message)) { ownedIndexes.push(index); return false }
    return message?.role === 'system' && typeof message.content === 'string'
      && message.content.includes(PRESENTATION_PROMPT_POLICY)
      && message.content.includes(PRESENTATION_VISUAL_POLICY)
  })
  if (!enabled || policyAlreadyLoaded) {
    return source.some(isOwnedPresentationPrompt) ? source.filter((message) => !isOwnedPresentationPrompt(message)) : source
  }
  if (ownedIndexes.length === 1 && source[ownedIndexes[0]].content === PRESENTATION_RUNTIME_PROMPT) return source
  if (ownedIndexes.length > 0) {
    return source.flatMap((message, index) => (!isOwnedPresentationPrompt(message)
      ? [message]
      : index === ownedIndexes[0] ? [{ ...message, content: PRESENTATION_RUNTIME_PROMPT }] : []))
  }
  const firstNonSystem = source.findIndex((message) => message?.role !== 'system')
  const index = firstNonSystem < 0 ? source.length : firstNonSystem
  return [...source.slice(0, index), { role: 'system', content: PRESENTATION_RUNTIME_PROMPT }, ...source.slice(index)]
}

export function synchronizePresentationPromptContext(s) {
  const currentText = s.activeArtifactContractText || s.artifactAuthorizationText
  let enabled = false
  if (s.job?.origin === 'chat' && s.intentMode !== 'answer' && !hasEffectiveReadOnlyBoundary(currentText, s.previousUserPrompt)) {
    enabled = s.expectedArtifactTools.has('create_pptx')
    if (!enabled && s.mutationExecutionRequested) {
      const delivery = resolveSharedArtifactDeliveryTargets(currentText, s.artifactIntentOptions)
      enabled = ['patch_intent', 'mixed_intent'].includes(delivery.intent) && delivery.workspaceArtifactTypes.includes('pptx')
    }
  }
  s.convo = replacePresentationPromptContext(s.convo, { enabled })
}

function isOwnedWebpagePrompt(message) {
  return message?.role === 'system' && typeof message.content === 'string'
    && message.content === WEBPAGE_RUNTIME_PROMPT
}

export function replaceWebpagePromptContext(messages = [], { enabled = false } = {}) {
  const source = Array.isArray(messages) ? messages : []
  const ownedIndexes = []
  const policyAlreadyLoaded = source.some((message, index) => {
    if (isOwnedWebpagePrompt(message)) { ownedIndexes.push(index); return false }
    return message?.role === 'system' && typeof message.content === 'string'
      && message.content.includes(WEBPAGE_PROMPT_POLICY)
      && message.content.includes(WEBPAGE_VISUAL_POLICY)
  })
  if (!enabled || policyAlreadyLoaded) {
    return source.some(isOwnedWebpagePrompt) ? source.filter((message) => !isOwnedWebpagePrompt(message)) : source
  }
  if (ownedIndexes.length === 1) return source
  if (ownedIndexes.length > 0) {
    return source.flatMap((message, index) => (!isOwnedWebpagePrompt(message)
      ? [message]
      : index === ownedIndexes[0] ? [{ ...message, content: WEBPAGE_RUNTIME_PROMPT }] : []))
  }
  const firstNonSystem = source.findIndex((message) => message?.role !== 'system')
  const index = firstNonSystem < 0 ? source.length : firstNonSystem
  return [...source.slice(0, index), { role: 'system', content: WEBPAGE_RUNTIME_PROMPT }, ...source.slice(index)]
}

export function synchronizeWebpagePromptContext(s) {
  const currentText = s.activeArtifactContractText || s.artifactAuthorizationText
  let enabled = false
  if (s.job?.origin === 'chat' && s.intentMode !== 'answer' && !hasEffectiveReadOnlyBoundary(currentText, s.previousUserPrompt)) {
    enabled = s.expectedArtifactTools.has('create_html_app') || s.authorizedArtifactTools.has('create_html_app')
    if (!enabled && s.mutationExecutionRequested) {
      const delivery = resolveSharedArtifactDeliveryTargets(currentText, s.artifactIntentOptions)
      enabled = delivery.workspaceArtifactTypes.includes('html')
    }
  }
  s.convo = replaceWebpagePromptContext(s.convo, { enabled })
}
import { messageTextContent } from './runtimeState.js'
import { allowedArtifactTools, isFileArtifactTool, parseSkillIdFromPrompt, resolveArtifactDeliveryTargets } from '../artifactIntent.js'
import { replaceRuntimeCapabilityBlock } from '../runtimeCapabilities.js'
import { ARTIFACT_DELIVERY_GUARD_MARKER, VERIFICATION_TOOLS } from './heuristics/constants.js'
import { hasCommandExecutionTool, isCommandExecutionTool, toolNameFromSpec } from './heuristics/htmlArtifactInput.js'
import { shouldRequirePdfLayoutVerification } from './heuristics/capabilityChecks.js'

const STEERING_ARTIFACT_TERMS = new Map([
  ['create_html_app', '(?:网页|网站|页面|HTML(?:\\s*(?:文件|页面))?|web(?:site|page)|site)'],
  ['create_pptx', '(?:PPTX?|幻灯片|演示文稿|PowerPoint|slide(?:\\s*deck)?)'],
  ['create_docx', '(?:DOCX?|Word(?:\\s*document)?|文档|报告文件)'],
  ['create_xlsx', '(?:XLSX?|Excel|电子表格|工作簿|spreadsheet|workbook)'],
  ['create_pdf', '(?:PDF(?:\\s*(?:文件|文档))?)'],
  ['generate_image', '(?:图片|图像|插图|海报|image|picture)'],
])

function cancelledArtifactToolsFromSteering(value) {
  const text = String(value || '')
  const cancelled = new Set()
  for (const [toolName, term] of STEERING_ARTIFACT_TERMS) {
    const explicitCancellation = new RegExp([
      `(?:不要|不再|停止|别|不用|不需要)(?:再|继续)?\\s*(?:生成|创建|制作|输出|导出|交付|调用)\\s*(?:(?:任何|新的?|一张|一个|一份)\\s*)*${term}`,
      `(?:取消|放弃|去掉|删除|无需|不必|不再需要)\\s*(?:生成|创建|制作|输出|导出|交付)?\\s*(?:(?:任何|新的?|一张|一个|一份)\\s*)*${term}`,
      `不要\\s*(?:(?:任何|新的?|一张|一个|一份)\\s*)*${term}(?:文件|产物)?(?:了|啦)?(?=[，,。；;！!？?\\s]|$)`,
      `${term}\\s*(?:不要|无需|不必|不再)\\s*(?:生成|创建|制作|输出|导出|交付)`,
      `(?:do\\s+not|don't|no\\s+longer|stop|cancel)\\s+(?:create|generate|make|export|deliver|produce)\\s+(?:a\\s+|an\\s+|any\\s+|new\\s+)?${term}`,
    ].join('|'), 'i')
    if (explicitCancellation.test(text)) cancelled.add(toolName)
  }
  return cancelled
}

function steeringDefinesExclusiveArtifactContract(value, detectedTools) {
  if (!(detectedTools instanceof Set) || detectedTools.size === 0) return false
  const text = String(value || '')
  return /(?:只|仅)(?:需|需要|要|生成|创建|制作|输出|导出|交付|保留|使用|用)|(?:改为|换成|替换为)\s*(?:只|仅)?|\bonly\b|\binstead\b/i.test(text)
}

export function installArtifactSteeringContract(s) {
  const { ARTIFACT_RECOVERY_DIAGNOSIS_MARKER, ARTIFACT_RECOVERY_FORCE_MARKER, LIVE_ARTIFACT_CONTRACT_MARKER } = s.d

  s.refreshArtifactContractFromSteering = (value) => {
    const text = String(value || '').trim()
    if (!text) return false

    const steeringSkillId = parseSkillIdFromPrompt(text)
    const detectedTools = new Set(
      [...allowedArtifactTools(text, {
        ...s.artifactIntentOptions,
        skillId: steeringSkillId || undefined,
      })].filter((name) => s.artifactToolSpecCatalog.has(name)),
    )
    const cancelledTools = cancelledArtifactToolsFromSteering(text)
    const exclusive = steeringDefinesExclusiveArtifactContract(text, detectedTools)
    if (!exclusive && detectedTools.size === 0 && cancelledTools.size === 0) return false

    const previousAuthorizedTools = new Set(s.authorizedArtifactTools)
    const previousRequiredTools = new Set(s.expectedArtifactTools)
    const nextAuthorizedTools = exclusive
      ? detectedTools
      : new Set([...s.authorizedArtifactTools, ...detectedTools])
    const nextRequiredTools = exclusive
      ? detectedTools
      : new Set([...s.expectedArtifactTools, ...detectedTools])
    for (const name of cancelledTools) {
      nextAuthorizedTools.delete(name)
      nextRequiredTools.delete(name)
    }
    const changed = previousAuthorizedTools.size !== nextAuthorizedTools.size
      || [...previousAuthorizedTools].some((name) => !nextAuthorizedTools.has(name))
      || previousRequiredTools.size !== nextRequiredTools.size
      || [...previousRequiredTools].some((name) => !nextRequiredTools.has(name))
    if (!changed) {
      s.activeArtifactContractText = text
      return false
    }

    s.authorizedArtifactTools.clear()
    s.expectedArtifactTools.clear()
    for (const name of nextAuthorizedTools) s.authorizedArtifactTools.add(name)
    for (const name of nextRequiredTools) {
      if (s.artifactDeliveryStep && nextAuthorizedTools.has(name)) s.expectedArtifactTools.add(name)
    }
    s.activeArtifactContractText = text
    s.requiresPersistedArtifact = s.expectedArtifactTools.size > 0 && s.artifactDeliveryStep
    s.pdfLayoutDeliveryEligible = s.expectedArtifactTools.size === 0
      || s.expectedArtifactTools.has('create_pdf')
    s.requiresSourceHandoffProtection = !s.codeSnippetRequested && (
      s.directExecutionRequested || s.requiresPersistedArtifact || s.revisesAdjacentArtifact
    )
    s.requiresLocalArtifactDelivery = ['workspace_file', 'mixed'].includes(
      resolveArtifactDeliveryTargets(text, s.artifactIntentOptions).target,
    ) || s.artifactRevisionMode === 'replace_original'
      || Boolean(String(s.outputDirectoryContext.defaultOutputDirectory || '').trim())

    // Steering changes which artifact calls are authorized and which outputs
    // must be delivered; it must not mutate the model-visible chat catalog.
    // Background jobs keep their narrower artifact contract.
    if (s.job?.origin !== 'chat') {
      const activeByName = new Map(
        s.activeToolSpecs
          .filter((spec) => !isFileArtifactTool(spec?.function?.name)
            || s.authorizedArtifactTools.has(spec.function.name))
          .map((spec) => [spec?.function?.name, spec]),
      )
      if (s.artifactDeliveryStep) {
        for (const name of s.authorizedArtifactTools) {
          const spec = s.artifactToolSpecCatalog.get(name)
          if (spec) activeByName.set(name, spec)
        }
      }
      s.activeToolSpecs = [...activeByName.values()].filter(Boolean)
      if (s.hasManagedAttachments) {
        s.activeToolSpecs = s.activeToolSpecs.filter(
          (spec) => spec?.function?.name !== 'request_directory',
        )
      }
    }
    s.availableVerificationToolNames = s.activeToolSpecs
      .map(toolNameFromSpec)
      .filter((name) => VERIFICATION_TOOLS.has(name) || isCommandExecutionTool(name))
    s.requiresPdfLayoutVerification = s.mutationExecutionRequested
      && s.pdfLayoutDeliveryEligible
      && shouldRequirePdfLayoutVerification(text)
      && hasCommandExecutionTool(s.activeToolSpecs)

    s.artifactDeliveryRetries = 0
    s.clearArtifactRecovery()
    s.recomputeDeliveredArtifactTools()
    s.invalidateDeliverableSelection()
    s.convo = s.convo.filter((message) => {
      if (message?.role !== 'system') return true
      const content = messageTextContent(message?.content)
      return !content.includes(ARTIFACT_DELIVERY_GUARD_MARKER)
        && !content.includes(ARTIFACT_RECOVERY_DIAGNOSIS_MARKER.wire)
        && !content.includes(ARTIFACT_RECOVERY_FORCE_MARKER.wire)
        && !content.includes(LIVE_ARTIFACT_CONTRACT_MARKER.wire)
    })
    s.convo = replaceRuntimeCapabilityBlock(s.convo, {
      toolSpecs: s.activeToolSpecs,
      approvalMode: s.approvalMode,
      ...s.outputDirectoryContext,
    })
    synchronizePresentationPromptContext(s)
    synchronizeWebpagePromptContext(s)
    const removed = [...previousAuthorizedTools]
      .filter((name) => !s.authorizedArtifactTools.has(name))
    const added = [...s.expectedArtifactTools]
      .filter((name) => !previousRequiredTools.has(name))
    s.convo.push({
      role: 'system',
      content: [
        LIVE_ARTIFACT_CONTRACT_MARKER.wire,
        'The latest live user direction has updated the relevant parts of the file-delivery contract.',
        `Required artifact generators now: ${[...s.expectedArtifactTools].join(', ') || '(none)'}.`,
        removed.length > 0
          ? `Cancelled artifact generators: ${removed.join(', ')}. Do not call or deliver them.`
          : '',
        added.length > 0 ? `Newly required artifact generators: ${added.join(', ')}.` : '',
        'Use only the currently exposed tools. Earlier recovery prompts for cancelled generators are obsolete.',
      ].filter(Boolean).join(' '),
    })
    return true
  }
}
