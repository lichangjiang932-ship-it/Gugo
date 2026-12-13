import { expireStaleApprovals, getParkedJobApproval, listParkedJobApprovalCandidates } from './approvalStore.js'
import { getJobTurnCheckpoint } from './jobTurnCheckpointStore.js'
import { resumeJobAfterApprovalTransition } from './jobRuntimeTransitionStore.js'
import {
  appendJobEvent,
  getJob as getJobRow,
  listJobSteps,
  listRecoverableJobs,
  updateJob,
  updateJobStep,
} from './jobStore.js'
import { releaseAllJobSteeringLeases } from './jobSteeringStore.js'
import { clearResumedJobOutcomeDiagnostics } from './jobWorkflow.js'
import { latestPersistedOutcomeFields } from './jobRuntimeProjection.js'
import { hasValidPersistedJobIdentity } from './jobRuntimeIdentity.js'

const RECOVERABLE_STATUSES = new Set(['planning', 'running', 'awaiting_approval'])

function resetRunningSteps(jobId) {
  const runningSteps = listJobSteps(jobId).filter((step) => step.status === 'running')
  const diagnostics = latestPersistedOutcomeFields(runningSteps)
  for (const step of runningSteps) {
    updateJobStep(step.id, {
      status: 'queued',
      output: clearResumedJobOutcomeDiagnostics(step.output),
      error: null,
      startedAt: null,
      finishedAt: null,
    })
  }
  return diagnostics
}

const APPROVAL_STOP = Object.freeze({
  expired: ['JOB_APPROVAL_EXPIRED', 'approval_expired', 'Approval expired; retry the job to request a new approval.'],
  denied: ['JOB_APPROVAL_DENIED', 'approval_denied', 'Approval was denied; the job was not resumed.'],
  cancelled: ['JOB_APPROVAL_CANCELLED', 'approval_cancelled', 'Approval was cancelled; the job was not resumed.'],
  unverified: ['JOB_APPROVAL_CHECKPOINT_UNVERIFIED', 'approval_checkpoint_unverified',
    'The original approval could not be matched to a safe execution checkpoint. Review prior changes before retrying.'],
})

function settleApprovalStop(job, approval, [code, reason, error]) {
  const now = Date.now()
  for (const step of listJobSteps(job.id)) {
    if (step.status !== 'running' || (approval.stepId && step.id !== approval.stepId)) continue
    updateJobStep(step.id, { status: 'failed', error, finishedAt: now }, now)
  }
  const updatedJob = updateJob(job.id, { status: 'failed', error, finishedAt: now }, now)
  const event = appendJobEvent({
    jobId: job.id,
    stepId: approval.stepId,
    type: 'failed',
    code,
    payload: { reason, approvalId: approval.id, decision: approval.status, nextAction: 'retry_job' },
    now,
  })
  return { job: updatedJob, event }
}

function hasApprovalResumeCheckpoint(job, approval) {
  const step = listJobSteps(job.id).find((candidate) => ['running', 'queued', 'pending'].includes(candidate.status))
  if (!step || step.id !== approval.stepId) return false
  const checkpoint = getJobTurnCheckpoint({ jobId: job.id, stepId: step.id, userId: job.userId })
  const calls = checkpoint?.state?.toolCalls
  // An executing call may already have changed the world. Don't redispatch it
  // just because there is an approval receipt; that only proves authorization.
  return Array.isArray(calls) && !calls.some((call) => call?.checkpointStatus === 'executing')
    && calls.some((call) => call?.name === approval.toolName && call.checkpointApprovalId === approval.id
      && (call.checkpointStatus === 'awaiting_approval'
        || (call.checkpointStatus === 'completed' && call.checkpointResult != null)))
}

function recoverOwnedApproval(job, { leaseOwnerId, approvalId, stepId }) {
  if (job.cancelRequested) return null
  const approval = getParkedJobApproval({ jobId: job.id, userId: job.userId })
  if (!approval || (approvalId && approval.id !== approvalId) || (stepId && approval.stepId !== stepId)) return null
  if (Object.hasOwn(APPROVAL_STOP, approval.status)) return settleApprovalStop(job, approval, APPROVAL_STOP[approval.status])
  if (approval.status !== 'approved' && approval.status !== 'edited') return null
  if (!hasApprovalResumeCheckpoint(job, approval)) return settleApprovalStop(job, approval, APPROVAL_STOP.unverified)
  const transition = resumeJobAfterApprovalTransition({
    jobId: job.id, userId: job.userId, stepId: approval.stepId, approval, leaseOwnerId,
  })
  return transition.changed ? { job: getJobRow(job.id, { userId: job.userId }), event: transition.event } : null
}

function recoverOwnedJob(candidate, { approvalOnly, leaseOwnerId, approvalId, stepId }) {
  const job = getJobRow(candidate.id, { userId: candidate.userId })
  if (!hasValidPersistedJobIdentity(job) || job.userId !== candidate.userId) return null
  if (job.status === 'awaiting_approval') return recoverOwnedApproval(job, { leaseOwnerId, approvalId, stepId })
  if (approvalOnly) return null

  let event
  if (['planning', 'running'].includes(job.status)) {
    updateJob(job.id, { status: 'queued', error: null, finishedAt: null })
    const recoveredDiagnostics = resetRunningSteps(job.id)
    event = appendJobEvent({
      jobId: job.id,
      type: 'recovered',
      code: 'JOB_PROCESS_RESTART_RECOVERED',
      payload: {
        ...recoveredDiagnostics,
        reason: 'process_restart_recovery',
        nextAction: 'resume_execution',
      },
    })
  } else {
    return null
  }

  return { job: { ...job, status: 'queued' }, event }
}

function recoverCandidates(candidates, { lease, cacheJobOwner, emit, hasActiveJob = () => false }, selection = {}) {
  const recovered = []
  for (const candidate of candidates) {
    if (!RECOVERABLE_STATUSES.has(candidate.status)) continue
    if (!hasValidPersistedJobIdentity(candidate)) continue
    const scope = { jobId: candidate.id }
    // A stale local controller must exit before this runtime can reuse its owner id.
    if (hasActiveJob(candidate.id) || lease.isActive(scope)) continue
    const recoveryLease = lease.acquire(scope)
    if (!recoveryLease) continue
    try {
      const outcome = lease.runIfOwned(scope, () => recoverOwnedJob(candidate, { ...selection, leaseOwnerId: lease.ownerId }))
      if (outcome?.owned && outcome.value) {
        const { job, event } = outcome.value
        cacheJobOwner(job.id, job.userId)
        emit(event)
        recovered.push(job)
      }
    } finally {
      recoveryLease.release()
    }
  }
  return recovered
}

export function recoverRuntimeJobs(options) {
  releaseAllJobSteeringLeases()
  expireStaleApprovals()
  return recoverCandidates(listRecoverableJobs(), options)
}

export function recoverParkedJobApprovals(options, now = Date.now()) {
  expireStaleApprovals({ now })
  return recoverCandidates(listParkedJobApprovalCandidates(now), options, { approvalOnly: true })
}

export function recoverOneParkedJobApproval({ jobId, userId, stepId, approvalId }, options) {
  if (!jobId || !userId) return
  const candidate = getJobRow(jobId, { userId })
  if (!candidate || candidate.status !== 'awaiting_approval') return
  recoverCandidates([candidate], options, { approvalOnly: true, stepId, approvalId })
}
