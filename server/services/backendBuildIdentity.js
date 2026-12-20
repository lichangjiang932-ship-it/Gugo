import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { logWarn } from '../utils/logger.js'
import { SERVER_APPLICATION_ROOT } from '../utils/serverApplicationRoot.js'

// A stable, bounded fingerprint of Gugo-owned agent and host core source at
// startup. This is not a full release manifest or proof about lazy modules,
// dependencies, configuration, or later edits to the installed files.
export const STARTUP_CORE_BUILD_INPUTS = Object.freeze([
  'package.json',
  'config/models.capabilities.json',
  'server/adapters/agentBudgetRuntime.js',
  'server/adapters/modelBudget.js',
  'server/adapters/modelCapabilityRegistry.js',
  'server/adapters/modelInvocationRuntime.js',
  'server/adapters/modelRequestBuilder.js',
  'server/adapters/modelResponseStream.js',
  'server/adapters/modelStreamingTransport.js',
  'server/adapters/modelWireBudget.js',
  'server/adapters/gitWorkbench.js',
  'server/adapters/gitWorkbenchBase.js',
  'server/adapters/modelProxyHttp.js',
  'server/adapters/modelRuntimeCatalog.js',
  'server/appServer.js',
  'server/core/builtinHttpCapabilities.js',
  'server/services/backendBuildIdentity.js',
  'server/services/chatToolSelection.js',
  'server/services/checkEvidence.js',
  'server/services/htmlDraftPolicy.js',
  'server/services/loop/compactionCheckpoint.js',
  'server/services/loop/acceptanceGate.js',
  'server/services/loop/deliverySource.js',
  'server/services/loop/executeToolCalls.js',
  'server/services/loop/finalAnswerEvidenceReview.js',
  'server/services/loop/heuristics/deletionTargets.js',
  'server/services/loop/heuristics/mutationClassification.js',
  'server/services/loop/heuristics/mutationVerification.js',
  'server/services/loop/heuristics/nodeCleanup.js',
  'server/services/loop/heuristics/windowsCmdInspection.js',
  'server/services/loop/lightMutationDiskVerifier.js',
  'server/services/loop/localArtifactPublication.js',
  'server/services/loop/localReadEvidenceGate.js',
  'server/services/loop/existingHtmlDelivery.js',
  'server/services/loop/mutationVerificationRecovery.js',
  'server/services/loop/requestedMutationContract.js',
  'server/services/loop/requestedProjectCheck.js',
  'server/services/loop/runtime-createOutcomeRecorder.js',
  'server/services/loop/runtime-executeToolCalls.js',
  'server/services/loop/runtime-initializeArtifacts.js',
  'server/services/loop/runtime-initializeCompletion.js',
  'server/services/loop/runtime-initializeExecution.js',
  'server/services/loop/runtime-initializeInputs.js',
  'server/services/loop/runtime-processModelResult.js',
  'server/services/loop/runtime-recordMutationEvidence.js',
  'server/services/loop/runtime-runModelRequest.js',
  'server/services/loop/runtime-toolCallExecution.js',
  'server/services/loop/runtime.js',
  'server/services/loop/runtimeState.js',
  'server/services/loop/taskVerificationCheckScope.js',
  'server/services/loop/taskVerificationCliProfiles.js',
  'server/services/loop/taskVerificationRepairState.js',
  'server/services/loop/textDraft.js',
  'server/services/loop/toolDiscovery.js',
  'server/services/loop/workCycle.js',
  'server/services/loop/workspaceFsBaseline.js',
  'server/services/runtimeServerStartup.js',
  'server/services/subagentBatchRuntime.js',
  'server/services/toolImplementationRevision.js',
  'server/services/turnCancellationRuntime.js',
  'server/services/turnEngineHost.js',
  'server/services/turnExecutionRuntime.js',
  'server/services/turnTerminalEvidenceRuntime.js',
  'server/services/turnLoopExecutionRuntime.js',
  'server/services/turnMessageHistoryTrace.js',
  'server/services/turnRecoveryProjection.js',
  'server/services/turnResumeRuntime.js',
  'server/services/windowsVisualRenderer.js',
  'server/start.js',
  'shared/artifactIntent.js',
  'shared/artifactIntentRules.js',
  'shared/runtimeCapabilities.js',
])
const MAX_CORE_SOURCE_BYTES = 2 * 1024 * 1024
const STAT_OPTIONS = { bigint: true }

function sameSource(before, after) {
  return after.isFile()
    && before.dev === after.dev
    && before.ino === after.ino
    && before.size === after.size
    && before.mtimeNs === after.mtimeNs
    && before.ctimeNs === after.ctimeNs
}

function readCoreSource(file, remainingBytes) {
  if (fs.realpathSync(file) !== file) throw new Error('Unexpected core source link')
  const info = fs.lstatSync(file, STAT_OPTIONS)
  if (!info.isFile() || info.size === 0n || info.size > BigInt(remainingBytes)) {
    throw new Error('Unavailable core source')
  }
  const fd = fs.openSync(file, 'r')
  try {
    if (!sameSource(info, fs.fstatSync(fd, STAT_OPTIONS))) throw new Error('Core source moved')
    const bytes = Buffer.alloc(Number(info.size))
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) {
      throw new Error('Incomplete core source')
    }
    return { file, info, bytes }
  } finally {
    fs.closeSync(fd)
  }
}

function fingerprintCoreBuild(applicationRoot) {
  try {
    const root = fs.realpathSync(applicationRoot)
    const digest = createHash('sha256').update('gugo-backend-startup-core-v1\0')
    const identities = []
    let remainingBytes = MAX_CORE_SOURCE_BYTES
    for (const entry of STARTUP_CORE_BUILD_INPUTS) {
      const { file, info, bytes } = readCoreSource(path.join(root, entry), remainingBytes)
      digest.update(entry).update('\0').update(String(bytes.length)).update('\0').update(bytes)
      remainingBytes -= bytes.length
      identities.push({ file, info })
    }
    // Never publish a partial or obviously mixed snapshot if source changed
    // while collecting it. Avoid disk I/O entirely when serving the receipt.
    if (identities.some(({ file, info }) => !sameSource(info, fs.lstatSync(file, STAT_OPTIONS)))) {
      return null
    }
    return 'sha256:' + digest.digest('hex')
  } catch {
    return null
  }
}

const id = fingerprintCoreBuild(SERVER_APPLICATION_ROOT)
const startupBuildIdentity = Object.freeze({
  id,
  source: id === null ? 'unknown' : 'startup-core',
  startedAt: new Date(performance.timeOrigin).toISOString(),
  instanceId: randomUUID(),
})

if (startupBuildIdentity.source === 'unknown') {
  const { source, startedAt } = startupBuildIdentity
  logWarn('backend.build_identity', 'Core fingerprint unavailable', { source, startedAt })
}

export function readBackendBuildIdentity() {
  return startupBuildIdentity
}
