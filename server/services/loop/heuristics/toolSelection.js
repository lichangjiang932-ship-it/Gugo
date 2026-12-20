import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { CONNECTOR_TOOL_SPECS } from '../../connectorTools.js'
import { allowedArtifactTools, isFileArtifactTool } from '../../artifactIntent.js'
import { createLocalFileArtifact, createLocalFileArtifactAsync } from '../../artifactGen.js'
import { isArtifactValidationInterruption, validateGeneratedArtifactFile } from '../../generatedArtifactFormatValidation.js'
import { getBuiltinSpec, listBuiltinSpecs } from '../../toolRegistry.js'
import { resolveInWorkspace } from '../../../adapters/fsShellTools.js'
import { hasEffectiveReadOnlyBoundary, isArtifactOnlyRequest, selectChatToolSpecs } from '../../chatToolSelection.js'
import { persistGeneratedArtifact } from './artifactPublishing.js'
import { getTurnArtifactByIdInTurn } from '../../turnArtifactStore.js'
import { getArtifactById } from '../../jobStore.js'
import { COMMAND_OUTPUT_TOOL_NAMES, LOCAL_ARTIFACT_TOOL_NAMES } from './htmlArtifactInput.js'
import { hasConfiguredLspProvider } from '../../lspRuntime.js'

export const SERVER_TOOL_SPECS = [...listBuiltinSpecs(), ...CONNECTOR_TOOL_SPECS].filter(Boolean)

const STRUCTURALLY_VERIFIABLE_LOCAL_EXTENSIONS = new Set(['.docx', '.pptx', '.xlsx', '.pdf', '.png', '.jpg', '.jpeg', '.webp'])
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

export function localArtifactCandidates(call, result) {
  if (['write_file', 'file_download', 'browser_download'].includes(call?.name)) return [{ path: result?.path || call?.args?.path, scope: result?.scope }]
  if (call?.name === 'image_transform') return [{ path: result?.path || call?.args?.output_path, scope: result?.scope }]
  if (call?.name === 'media_transform') return [{ path: result?.path || result?.output_path || call?.args?.output_path, scope: result?.scope }]
  if (call?.name === 'pdf_transform') return (Array.isArray(result?.outputs) ? result.outputs : []).map((output) => ({ path: output?.path, scope: output?.scope }))
  if (call?.name === 'archive_create') return [{ path: result?.output || call?.args?.output, scope: result?.scope }]
  if (!COMMAND_OUTPUT_TOOL_NAMES.has(call?.name)) return []
  return (Array.isArray(result?.verifiedOutputs) ? result.verifiedOutputs : []).filter((output) => output?.type === 'file')
}

export function resolveLocalArtifactSource(candidate, call, result) {
  const reported = String(candidate?.path || '').trim()
  const declared = String(candidate?.declaredPath || '').trim()
  if (reported && path.isAbsolute(reported)) return reported
  if (candidate?.scope === 'workspace' && reported) return resolveInWorkspace(reported)
  if (declared && path.isAbsolute(declared)) return declared
  const cwd = String(result?.cwd || call?.args?.cwd || '').trim()
  return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, declared || reported) : resolveInWorkspace(reported || declared)
}

export function localArtifactPublicationKey({ call, job, step, candidateIndex = 0, toolCallId = '' } = {}) {
  const ownerId = String(job?.userId || '').trim()
  const callId = String(toolCallId || call?.id || '').trim()
  const jobId = String(job?.id || '').trim()
  if (!ownerId || !callId || !jobId) return ''
  const index = Math.max(0, Math.floor(Number(candidateIndex) || 0))
  if (job?.origin === 'chat') {
    const sessionId = String(job?.sessionId || '').trim()
    return sessionId ? JSON.stringify(['local-tool-artifact-v1', ownerId, 'turn', sessionId, jobId, callId, index]) : ''
  }
  const stepId = String(step?.id || '').trim()
  return stepId ? JSON.stringify(['local-tool-artifact-v1', ownerId, 'job', jobId, stepId, callId, index]) : ''
}

function localArtifactPublicationFailure(error, { candidateIndex, sourcePath }) {
  const causeCode = String(error?.code || 'UNKNOWN').slice(0, 80)
  const sourceMissing = ['ENOENT', 'ENOTDIR'].includes(causeCode) || ['ENOENT', 'ENOTDIR'].includes(String(error?.cause?.code || ''))
  const validationFailed = error?.artifactValidationFailure === true || /^ARTIFACT_FORMAT_/.test(causeCode)
  const baseName = path.basename(String(sourcePath || '')) || 'the file'
  return {
    code: validationFailed ? 'artifact_validation_failed' : 'artifact_publication_failed',
    phase: validationFailed ? 'validation' : 'publication',
    causeCode, candidateIndex, filename: path.basename(String(sourcePath || '')) || null,
    retryable: validationFailed || (!sourceMissing && error?.retryable === true),
    message: validationFailed
      ? `The local output was created, but ${baseName} failed bounded structure validation (${causeCode}). Regenerate that exact output with the producing tool before delivery.`
      : sourceMissing
        ? 'The local output disappeared before its downloadable copy could be published. Do not rerun the source tool automatically.'
        : `The local output was created, but the artifact store could not publish it (${causeCode}). Do not rerun the source tool automatically.`,
  }
}

function attachLocalArtifactMetadata(artifacts, failures, verificationReceipts = []) {
  Object.defineProperty(artifacts, 'publicationFailures', { configurable: false, enumerable: false, writable: false, value: Object.freeze(failures.map((f) => Object.freeze({ ...f }))) })
  Object.defineProperty(artifacts, 'verificationReceipts', { configurable: false, enumerable: false, writable: false, value: Object.freeze(verificationReceipts.map((r) => Object.freeze({ ...r }))) })
  return artifacts
}

function localArtifactValidationType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase()
  if (!STRUCTURALLY_VERIFIABLE_LOCAL_EXTENSIONS.has(ext)) return ''
  return ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? 'image' : ext.slice(1)
}

async function validateLocalArtifactFile(filePath, filename, signal) {
  const artifactType = localArtifactValidationType(filename)
  if (!artifactType) return null
  const validation = await validateGeneratedArtifactFile({ filePath, filename, artifactType, signal })
  const digest = createHash('sha256')
  for await (const chunk of fs.createReadStream(filePath)) digest.update(chunk)
  return { verified: true, format: validation.format, byteLength: validation.byteLength, sha256: digest.digest('hex'), verifier: 'bounded_structure_parser', verifierVersion: 1 }
}

function persistedLocalArtifact({ artifact, job, step }) {
  const existing = job?.origin === 'chat'
    ? getTurnArtifactByIdInTurn({ id: artifact?.id, userId: job?.userId, sessionId: job?.sessionId, turnId: job?.id })
    : getArtifactById(artifact?.id)
  if (!existing || existing.userId !== job?.userId || existing.id !== artifact?.id
    || existing.filename !== artifact?.filename || existing.url !== artifact?.url || existing.type !== artifact?.type) return null
  if (job?.origin !== 'chat' && (existing.jobId !== job?.id || (existing.stepId || null) !== (step?.id || null))) return null
  return { ...artifact, ...existing }
}

export function persistLocalToolArtifacts({ call, result, job, step }) {
  if (result?.ok !== true || !LOCAL_ARTIFACT_TOOL_NAMES.has(call?.name)) return []
  const persisted = []
  const seen = new Set()
  for (const candidate of localArtifactCandidates(call, result)) {
    let artifact = null
    try {
      const sourcePath = resolveLocalArtifactSource(candidate, call, result)
      const key = process.platform === 'win32' ? sourcePath.toLowerCase() : sourcePath
      if (seen.has(key)) continue
      seen.add(key)
      artifact = createLocalFileArtifact({ sourcePath, filename: path.basename(sourcePath) })
      persistGeneratedArtifact({ artifact, args: { title: artifact.title }, job, step })
      persisted.push(artifact)
    } catch {
      if (artifact?.fullPath) { try { fs.unlinkSync(artifact.fullPath) } catch { /* orphan cleanup */ } }
    }
  }
  return persisted
}

export async function persistLocalToolArtifactsAsync({ call, result, job, step, toolCallId = '', includeOutput, signal }) {
  if (result?.ok !== true || !LOCAL_ARTIFACT_TOOL_NAMES.has(call?.name)) return attachLocalArtifactMetadata([], [], [])
  const persisted = []
  const publicationFailures = []
  const verificationReceipts = []
  const seen = new Set()
  const candidates = localArtifactCandidates(call, result)
  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
    const candidate = candidates[candidateIndex]
    if (includeOutput && !includeOutput(candidate)) continue
    let artifact = null
    let sourcePath = ''
    try {
      sourcePath = resolveLocalArtifactSource(candidate, call, result)
      const key = process.platform === 'win32' ? sourcePath.toLowerCase() : sourcePath
      if (seen.has(key)) continue
      seen.add(key)
      const sourceFilename = path.basename(sourcePath)
      let validation = null
      try { validation = await validateLocalArtifactFile(sourcePath, sourceFilename, signal) } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(String(error?.cause?.code || error?.code || ''))) throw error
      }
      const publicationKey = localArtifactPublicationKey({ call, job, step, candidateIndex, toolCallId })
      artifact = await createLocalFileArtifactAsync({ sourcePath, filename: sourceFilename, publicationKey })
      if (localArtifactValidationType(sourceFilename)) validation = await validateLocalArtifactFile(artifact.fullPath, artifact.filename, signal)
      try {
        persistGeneratedArtifact({ artifact, args: { title: artifact.title }, job, step })
        persisted.push(artifact)
      } catch (error) {
        const existing = artifact.idempotentPublication ? persistedLocalArtifact({ artifact, job, step }) : null
        if (!existing) throw error
        persisted.push(existing)
      }
      if (validation) {
        verificationReceipts.push({
          artifactId: artifact.id, filename: artifact.filename, path: String(candidate?.path || '').trim() || sourcePath,
          declaredPath: String(candidate?.declaredPath || '').trim() || null, sourcePath, artifactPath: artifact.fullPath,
          userId: String(job?.userId || '').trim(),
          sessionId: job?.origin === 'chat' ? String(job?.sessionId || '').trim() : null,
          turnId: job?.origin === 'chat' ? String(job?.id || '').trim() : null,
          jobId: String(job?.id || '').trim(), stepId: String(step?.id || '').trim() || null,
          toolCallId: String(toolCallId || call?.id || '').trim(), candidateIndex, ...validation,
        })
      }
    } catch (error) {
      if (artifact?.fullPath && !artifact.idempotentPublication) {
        try { await fs.promises.unlink(artifact.fullPath) } catch { /* orphan cleanup */ }
      }
      if (isArtifactValidationInterruption(error)) throw error
      publicationFailures.push(localArtifactPublicationFailure(error, { candidateIndex, sourcePath }))
    }
  }
  return attachLocalArtifactMetadata(persisted, publicationFailures, verificationReceipts)
}

export const selectToolSpecs = selectJobToolSpecs
