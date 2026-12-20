import {
  ARTIFACT_DELIVERY_TARGETS,
  ARTIFACT_TERMS,
  artifactDenialText,
  artifactInstructionText,
  extractFileTargetReferences,
  filenameEquals,
  isExistingAssetPlacement,
  parseArtifactSkillId,
  resolveArtifactToolForSkillId,
  SKILL_PREFIX,
  typeForArtifactTool,
} from './artifactIntentSupport.js'
import {
  ADDITIONAL_FORMAT_CUES, ADDITIONAL_IMAGE_PRODUCTION, MANAGED_ARTIFACT_DENIAL,
  allowsNamedOutput, artifactIntentRules, decide, hasRequestedFormat, requestsRevision,
} from './artifactIntentRules.js'
import { isToolFreeResponseRequest } from './toolFreeResponseIntent.js'
import { ARTIFACT_FILENAME_PRESERVATION } from './artifactRevisionMode.js'
export { resolveArtifactRevisionMode } from './artifactRevisionMode.js'

export {
  PPT_SKILL_ID_ALIASES,
  canonicalizeSkillId,
  isExplicitCodeSnippetRequest,
  isPdfToImageConversionRequest,
  stripRemoteUrlReferences,
} from './artifactIntentSupport.js'

export { ARTIFACT_DELIVERY_TARGETS, parseArtifactSkillId, resolveArtifactToolForSkillId }
export { isDirectWebpageOrder, classifySingleFileHtmlIntent } from './singleFileHtmlIntent.js'
import { classifySingleFileHtmlIntent } from './singleFileHtmlIntent.js'

const WORKSPACE_FILE_CUE = /(?:本地|工作区|项目(?:中|内|里)|仓库|目录|磁盘)(?:中|内|里|上|的)?[^。！？!?\n]{0,20}(?:现有|已有)?(?:原)?文件|(?:现有|已有)(?:的)?(?:本地|工作区|项目)?(?:原)?文件|(?:local|workspace|project|repository|on[- ]disk)\s+(?:existing\s+)?files?|existing\s+(?:local\s+|workspace\s+|project\s+)?files?/i
const LOCAL_PATH_CONTEXT = /(?:本地|工作区|当前?(?:的)?项目|项目(?:根)?目录|仓库|目录|磁盘|原文件|现有文件|已有文件|原版文件|local|workspace|project|repository|on[- ]disk|existing\s+file)/i
const LOCAL_MUTATION_ACTION = /(?:继续\s*)?(?:修改|编辑|更新|覆盖|改写|调整|优化|完善|润色|修复|替换|edit|update|modify|overwrite|revise|adjust|refine)\s*(?:这个|该|现有的?|已有的?|原版的?|原)?\s*$/i
const LOCAL_MUTATION_AFTER = /^\s*(?:这个|该|现有的?|已有的?|原版的?|原)?\s*(?:文件)?\s*(?:修改|编辑|更新|覆盖|改写|调整|优化|完善|润色|修复|替换|edit|update|modify|overwrite|revise|adjust|refine)\b/i
const FILE_CREATION_ACTION = /(?:新建|创建|生成|制作|导出|另存为|create|generate|make|produce|export|save\s+as)\s*(?:一个|一份|新的?|the|a|an)?\s*$/i
const LOCAL_PATCH_INTENT = /(?:修复|修改|编辑|更新|覆盖|改写|调整|优化|完善|润色|替换|fix|edit|update|modify|overwrite|revise|adjust|refine)/i

/**
 * Resolve local/workspace targets independently from managed artifact formats.
 * One local HTML edit therefore cannot disable an independently requested PDF,
 * PPTX, DOCX, XLSX, or image artifact in the same user turn.
 */
export function resolveArtifactDeliveryTargets(prompt = '', {
  priorArtifacts = [],
  priorArtifactTypes = [],
  hasExplicitManagedArtifactReference = false,
  skillId = undefined,
  intentMode = 'auto',
  readOnly = false,
} = {}) {
  if (isToolFreeResponseRequest(prompt)) {
    return {
      target: ARTIFACT_DELIVERY_TARGETS.STANDALONE,
      intent: 'none',
      localFileTargets: [],
      workspaceArtifactTypes: [],
      managedArtifactTypes: [],
    }
  }
  const source = artifactInstructionText(prompt).trim()
  const { text, references } = extractFileTargetReferences(source)
  const prior = Array.isArray(priorArtifacts) ? priorArtifacts : []
  const hasPriorArtifactContext = prior.length > 0
    || (Array.isArray(priorArtifactTypes) && priorArtifactTypes.length > 0)
  const localFileTargets = []
  const managedFileTargets = []
  let hasLocalPatchIntent = false
  // “保留原文件名” describes the replacement disposition; its “原文件”
  // substring is not evidence that the named file lives in the workspace.
  // Mask it at equal length so reference indices continue to line up.
  ARTIFACT_FILENAME_PRESERVATION.lastIndex = 0
  const localCueText = text.replace(
    ARTIFACT_FILENAME_PRESERVATION,
    (match) => ' '.repeat(match.length),
  )
  ARTIFACT_FILENAME_PRESERVATION.lastIndex = 0
  const globallyLocal = WORKSPACE_FILE_CUE.test(localCueText)
    || MANAGED_ARTIFACT_DENIAL.test(artifactDenialText(localCueText))
    || /(?:当前项目根目录|项目根目录|工作目录|authorized\s+(?:workspace|directory))/i.test(localCueText)

  for (const reference of references) {
    const before = text.slice(Math.max(0, reference.index - 64), reference.index)
    const after = text.slice(reference.index + reference.length, reference.index + reference.length + 40)
    const around = localCueText.slice(
      Math.max(0, reference.index - 48),
      reference.index + reference.length + 48,
    )
    const explicitPath = /^(?:[a-z]:[\\/]|\.{1,2}[\\/]|[\\/])/i.test(reference.path)
      || /[\\/]/.test(reference.path)
    const matchesPrior = prior.some((artifact) => filenameEquals(artifact?.filename, reference.filename))
    const explicitManaged = hasExplicitManagedArtifactReference && matchesPrior
    const localContext = globallyLocal || LOCAL_PATH_CONTEXT.test(around)
    const mutationContext = LOCAL_MUTATION_ACTION.test(before) || LOCAL_MUTATION_AFTER.test(after)
    const creationContext = FILE_CREATION_ACTION.test(before)
    const destination = decide(artifactIntentRules.file, {
      reference, text, source, before, after, around, explicitPath, explicitManaged, localContext,
      creation: creationContext, mutation: mutationContext,
    }, 'workspace')
    if (destination === 'ignore') continue
    const local = destination === 'workspace'
    ;(local ? localFileTargets : managedFileTargets).push({
      path: reference.path,
      filename: reference.filename,
      type: reference.type,
    })
    if (local && (mutationContext || LOCAL_PATCH_INTENT.test(before) || LOCAL_PATCH_INTENT.test(after))) {
      hasLocalPatchIntent = true
    }
  }

  const workspaceArtifactTypes = [...new Set(localFileTargets.map(({ type }) => type))]
  // File extensions are authoritative format declarations. Mask every
  // filename before running the looser semantic detector so a basename such
  // as report.pdf cannot also trigger DOCX through the word “report”. The
  // managed target types are unioned back explicitly below.
  const fileReferenceRanges = references
  let residualText = text
  for (const reference of [...fileReferenceRanges].sort((a, b) => b.index - a.index)) {
    residualText = `${residualText.slice(0, reference.index)}${' '.repeat(reference.length)}${residualText.slice(reference.index + reference.length)}`
  }

  const resolvedSkill = skillId === undefined ? parseArtifactSkillId(source) : skillId
  const skillType = typeForArtifactTool(resolveArtifactToolForSkillId(resolvedSkill))
  const residualSkill = skillType && workspaceArtifactTypes.includes(skillType) ? null : resolvedSkill
  if (!residualSkill && skillType) {
    residualText = residualText.replace(SKILL_PREFIX, (match) => ' '.repeat(match.length))
  }
  const singleFileHtmlIntent = classifySingleFileHtmlIntent(residualText, { intentMode, readOnly })
  const managedResidualTypes = resolveRequestedTypes(residualText.trim(), {
    skillType: typeForArtifactTool(resolveArtifactToolForSkillId(residualSkill)),
    singleFileHtmlIntent,
    creationOnly: hasLocalPatchIntent,
    priorArtifactTypes: localFileTargets.length > 0 ? [] : priorArtifactTypes,
    hasPriorArtifact: localFileTargets.length === 0 && hasPriorArtifactContext,
  })
  const managedArtifactTypes = [...new Set([
    ...managedFileTargets.map(({ type }) => type),
    ...managedResidualTypes,
  ])]

  const hasLocal = localFileTargets.length > 0
  const hasManaged = managedArtifactTypes.length > 0
  const hasPriorArtifact = prior.length > 0
  const target = hasLocal && hasManaged
    ? ARTIFACT_DELIVERY_TARGETS.MIXED
    : hasLocal
      ? ARTIFACT_DELIVERY_TARGETS.WORKSPACE_FILE
      : hasPriorArtifact && isArtifactRevisionRequest(source, { hasPriorArtifact: true })
        ? ARTIFACT_DELIVERY_TARGETS.MANAGED_ARTIFACT
        : ARTIFACT_DELIVERY_TARGETS.STANDALONE

  return {
    target,
    intent: hasLocalPatchIntent
      ? hasManaged ? 'mixed_intent' : 'patch_intent'
      : hasManaged ? 'create_intent' : 'none',
    localFileTargets,
    workspaceArtifactTypes,
    managedArtifactTypes,
  }
}

export function resolveArtifactDeliveryTarget(prompt = '', options = {}) {
  return resolveArtifactDeliveryTargets(prompt, options).target
}

export function isArtifactRevisionRequest(prompt = '', { hasPriorArtifact = false } = {}) {
  if (isToolFreeResponseRequest(prompt)) return false
  const text = artifactInstructionText(prompt).trim()
  return Boolean(text) && requestsRevision(text, hasPriorArtifact)
}

function normalizePriorArtifactTypes(values) {
  return new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim().toLowerCase().replace(/^\./, ''))
    .map((value) => value === 'ppt' ? 'pptx' : value === 'doc' ? 'docx' : value === 'xls' ? 'xlsx' : value)
    .filter((value) => Object.hasOwn(ARTIFACT_TERMS, value)))
}

export function hasExplicitArtifactRequest(prompt = '', type) {
  if (isToolFreeResponseRequest(prompt)) return false
  const text = artifactInstructionText(prompt).trim()
  return allowsNamedOutput(text) && hasRequestedFormat(text, type)
}

const ARTIFACT_TYPES = Object.keys(ARTIFACT_TERMS)

function resolveRequestedTypes(text, {
  skillType, singleFileHtmlIntent, creationOnly, priorArtifactTypes, hasPriorArtifact,
}) {
  const namedOutputAllowed = allowsNamedOutput(text)
  const requested = new Set(ARTIFACT_TYPES.filter(type => decide(artifactIntentRules.format, {
    type, text, skillType, singleFileHtmlIntent, creationOnly, namedOutputAllowed,
  })))
  if (creationOnly) return [...requested]

  const multiple = ADDITIONAL_FORMAT_CUES.some(pattern => pattern.test(text))
  for (const type of requested) {
    if (type === skillType) continue
    if (!decide(artifactIntentRules.companion, { type, text, requested, multiple, skillType }, true)) {
      requested.delete(type)
    }
  }

  const revision = isArtifactRevisionRequest(text, { hasPriorArtifact })
  const hasDocument = [...requested].some(type => type !== 'image')
  const placement = (revision || hasDocument) && isExistingAssetPlacement(text)
  const additionalImage = ADDITIONAL_IMAGE_PRODUCTION.test(text)
  if (requested.has('image') && !decide(artifactIntentRules.image, {
    text, hasDocument, placement, additionalImage, skillType, singleFileHtmlIntent,
  }, true)) requested.delete('image')

  // Decide against this turn's outputs before adding any inherited types.
  const implicit = requested.size === 0
  if (revision && (implicit || placement)) {
    for (const type of normalizePriorArtifactTypes(priorArtifactTypes)) {
      if (decide(artifactIntentRules.inherit, { type, placement, additionalImage, implicit })) requested.add(type)
    }
  }
  return ARTIFACT_TYPES.filter(type => requested.has(type))
}

export function detectArtifactIntent(prompt = '', options = {}) {
  const delivery = resolveArtifactDeliveryTargets(prompt, options)
  const managed = new Set(delivery.managedArtifactTypes)
  return Object.fromEntries(Object.keys(ARTIFACT_TERMS).map((type) => [type, managed.has(type)]))
}
