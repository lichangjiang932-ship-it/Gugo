import { artifactPreviewIdentity } from '../artifactPreviewIdentity.js'
import { clearVerifiedDeletionTargets } from './heuristics/mutationVerification.js'
import { isCommandExecutionTool, LOCAL_ARTIFACT_TOOL_NAMES } from './heuristics/htmlArtifactInput.js'
import { targetsMatch } from './heuristics/mutationClassification.js'
import { canVerifyCleanup, isRequiredRequestedTarget } from './existingHtmlDelivery.js'
import { currentTurnMessageStart, recoverCleanupTargets } from './runtimeState.js'

const WRITE_FILE_STANDALONE_DELIVERABLE_EXTS = new Set([
  '.html', '.htm', '.docx', '.pptx', '.xlsx', '.pdf',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.csv', '.md', '.txt', '.xml', '.zip',
])

function writeFileEligibleForLocalArtifactPublication(s, executedCall, outcome) {
  if (executedCall?.name !== 'write_file' || s.requiresPersistedArtifact) return true
  const rawPath = String(outcome.result?.path || executedCall?.args?.path || '').trim()
  const baseName = rawPath ? rawPath.replaceAll('\\', '/').split('/').at(-1) || '' : ''
  if (baseName.startsWith('_') && !isRequiredRequestedTarget(s, rawPath)) return false
  const ext = rawPath ? rawPath.slice(rawPath.lastIndexOf('.')).toLowerCase() : ''
  return WRITE_FILE_STANDALONE_DELIVERABLE_EXTS.has(ext)
}

function isOptionalPreview(s, target) {
  return /(?:^|[\\/])_[^\\/]*\.(?:html?|[cm]?js|py|ts)$/iu.test(target)
    && canVerifyCleanup(s, target)
}

export async function publishLocalArtifacts(s, outcome, executedCall, succeeded) {

  const declaredOutput = isCommandExecutionTool(executedCall?.name)
    && Array.isArray(outcome.result?.verifiedOutputs)
    && outcome.result.verifiedOutputs.some((output) => (
      output?.type === 'file' && Boolean(String(output?.declaredPath || '').trim())
    ))
  if (!succeeded || outcome.artifactId || (!s.localArtifactPublicationAllowed
    && !(s.requiresPersistedArtifact && declaredOutput))) return
  if (!LOCAL_ARTIFACT_TOOL_NAMES.has(executedCall?.name)) return
  if (!writeFileEligibleForLocalArtifactPublication(s, executedCall, outcome)) return
  const localArtifacts = await s.toolDispatch.persistLocalToolArtifactsAsync({
    call: executedCall,
    result: outcome.result,
    job: s.job,
    step: s.step,
    signal: s.signal,
    toolCallId: outcome.call?.id,
    includeOutput: s.requiresPersistedArtifact || !isCommandExecutionTool(executedCall)
      ? null : output => !isOptionalPreview(s, output.path || output.declaredPath),
  })
  const failures = Array.isArray(localArtifacts.publicationFailures)
    ? localArtifacts.publicationFailures
    : []
  const receipts = Array.isArray(localArtifacts.verificationReceipts)
    ? localArtifacts.verificationReceipts
    : []
  outcome.artifactValidationReceipts = receipts
  if (localArtifacts.length > 0) {
    outcome.artifactId = localArtifacts[0].id
    outcome.artifactIds = localArtifacts.map((artifact) => artifact.id)
    outcome.artifacts = localArtifacts.map(({ id, filename, type, url }) => ({
      id, filename, type, url,
      ...artifactPreviewIdentity({ filename, type }),
    }))
    outcome.result = {
      ...outcome.result,
      artifactId: localArtifacts[0].id,
      filename: localArtifacts[0].filename,
      url: localArtifacts[0].url,
      artifacts: outcome.artifacts,
      ...(receipts.length > 0
        ? { artifactValidation: { ok: true, receipts } }
        : {}),
    }
  }
  if (failures.length > 0) {
    const validationOnly = failures.every((failure) => failure.code === 'artifact_validation_failed')
    outcome.result = {
      ...outcome.result,
      artifactPublication: {
        ok: false,
        code: validationOnly ? 'artifact_validation_failed' : 'artifact_publication_failed',
        status: localArtifacts.length > 0 ? 'partial' : 'failed',
        retryable: failures.some((failure) => failure.retryable === true),
        message: validationOnly
          ? 'The local output was created, but its binary structure is invalid.'
          : localArtifacts.length > 0
            ? 'Some local outputs could not be added to the managed artifact store.'
            : 'The local output was created, but no downloadable artifact could be published.',
        guidance: validationOnly
          ? 'Regenerate the exact invalid output with a new producing tool call before delivery.'
          : 'Do not rerun the source tool automatically; verify its real side effects first.',
        failures,
      },
    }
  }
}

// Older shell runs published each declared preview as a managed copy. When
// every optional copy came from a removed helper, explicitly deliver none.
// Keep the stored receipts and any existing selection.
export function reconcileRemovedPreviewArtifacts(s, call, result) {
  const { userId, sessionId, id: turnId } = s.job
  if (!userId || !sessionId || !turnId || s.job.origin !== 'chat' || s.requiresPersistedArtifact
    || !s.artifactIds.length || s.hasCurrentDeliverableSelection() || !s.localHtmlDeliveryTargets.size
    || !targetsMatch(result.path, s.executionScope.projectDirectory, s.executionScope)) return
  const owned = new Map(s.toolDispatch.listTurnArtifacts({ userId, sessionId, turnId }).map(item => [item.id, item]))
  const sources = new Set()
  for (const id of s.artifactIds) {
    const source = owned.get(id)?.title
    const provenance = s.artifactProvenance.get(id)
    if (!id.startsWith('local-') || !isCommandExecutionTool(provenance?.toolName) || provenance.verified
      || !isOptionalPreview(s, source) || /[\\/]/u.test(source)) return
    sources.add(source)
  }
  const start = currentTurnMessageStart(s.convo, { steeringCount: s.appliedSteeringIds?.size })
  const removed = recoverCleanupTargets(s.convo.slice(start), sources, s.executionScope)
  if (removed.size !== sources.size) return
  clearVerifiedDeletionTargets(removed, call, result, s.executionScope)
  if (!removed.size) s.selectDeliverables({ artifact_ids: [] })
}
