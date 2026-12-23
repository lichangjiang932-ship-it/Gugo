import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createLocalFileArtifact, createLocalFileArtifactAsync } from './artifactLocalPublication.js'
import { isArtifactValidationInterruption, validateGeneratedArtifactFile } from './generatedArtifactFormatValidation.js'
import { persistGeneratedArtifact } from './artifactPublishing.js'
import { getTurnArtifactByIdInTurn } from './turnArtifactStore.js'
import { getArtifactById } from './jobStore.js'
import { LOCAL_ARTIFACT_TOOL_NAMES } from '../utils/artifactToolPolicy.js'
import { localArtifactCandidates, localArtifactPublicationKey, resolveLocalArtifactSource } from '../utils/localArtifactSource.js'

const STRUCTURALLY_VERIFIABLE_LOCAL_EXTENSIONS = new Set(['.docx', '.pptx', '.xlsx', '.pdf', '.png', '.jpg', '.jpeg', '.webp'])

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
