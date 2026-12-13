import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

process.env.APP_DATA_DIR = path.join(os.tmpdir(), 'yma-job-approval-restart-tests', String(process.pid))
process.env.APPROVAL_MODE = 'unattended'

const { JobRuntime } = await import('../server/services/jobRuntime.js')
const { appendJobEvent, appendJobSteps, createJob, getJobWithChildren, updateJob } = await import('../server/services/jobStore.js')
const { runToolsLoop } = await import('../server/services/jobTools.js')
const {
  createPendingApproval,
  decideApproval,
  listPendingApprovals,
} = await import('../server/services/approvalStore.js')
const { issueTestSession } = await import('./helpers/testAuth.js')
const { claimJobExecutionLease } = await import('../server/services/jobExecutionLeaseStore.js')
const { getJobTurnCheckpoint, saveJobTurnCheckpoint } = await import('../server/services/jobTurnCheckpointStore.js')

const userId = issueTestSession({ email: 'approval-restart@example.com' }).userId

function createAwaitingJob(id) {
  createJob({ id, userId, title: id, prompt: id, status: 'awaiting_approval' })
  appendJobSteps(id, [{ id: `${id}-step`, title: 'execute', kind: 'execute', status: 'running' }])
  return getJobWithChildren(id, { userId })
}

function createApproval(job) {
  return createPendingApproval({
    userId,
    origin: 'job',
    jobId: job.id,
    stepId: job.steps[0].id,
    toolName: 'bash_exec',
    args: { command: 'git status' },
    risk: 'medium',
    reason: 'shell',
    expiresAt: Date.now() + 60_000,
  })
}

test('startup settles a job with overdue approval without requeueing work', async () => {
  const job = createAwaitingJob('approval-expired-before-restart')
  const approval = createPendingApproval({
    userId, jobId: job.id, stepId: job.steps[0].id, toolName: 'write_file', expiresAt: Date.now() - 1,
  })
  let executions = 0
  const runtime = new JobRuntime({ executeStep: async () => { executions += 1; return { ok: true } } })
  const recovered = runtime.getJob(job.id, { userId })
  assert.equal(recovered.status, 'failed')
  assert.equal(recovered.steps[0].status, 'failed')
  assert.equal(recovered.events.at(-1)?.code, 'JOB_APPROVAL_EXPIRED')
  assert.equal(listPendingApprovals({ userId, status: 'expired' })[0]?.id, approval.id)
  await runtime.drain()
  assert.equal(executions, 0)
})

test('live maintenance settles orphaned expired approvals once and leaves newer requests alone', async (t) => {
  const now = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now })
  const runtime = new JobRuntime({ executeStep: async () => { assert.fail('an expired or still-pending job must not run') } })
  const overdue = createAwaitingJob('approval-expires-while-idle')
  const fresh = createAwaitingJob('approval-has-newer-request')
  const seed = (job, expiresAt) => createPendingApproval({
    userId, jobId: job.id, stepId: job.steps[0].id, toolName: 'write_file', expiresAt,
  })
  seed(overdue, now + 100)
  seed(fresh, now + 100)
  seed(fresh, now + 500)
  const currentOwner = runtime.runtimeCore.lease.acquire({ jobId: overdue.id })
  assert.ok(currentOwner)
  try {
    assert.deepEqual(runtime.recoverParkedApprovals(), [])
    t.mock.timers.setTime(now + 100)
    assert.deepEqual(runtime.recoverParkedApprovals(), [])
    assert.equal(runtime.getJob(overdue.id, { userId }).status, 'awaiting_approval')
  } finally {
    currentOwner.release()
  }
  assert.deepEqual(runtime.recoverParkedApprovals().map((job) => job.id), [overdue.id])
  assert.deepEqual(runtime.recoverParkedApprovals(), [])
  assert.equal(runtime.getJob(overdue.id, { userId }).status, 'failed')
  assert.equal(runtime.getJob(fresh.id, { userId }).status, 'awaiting_approval')
  await runtime.drain()
  updateJob(fresh.id, { status: 'completed', progress: 100, finishedAt: Date.now() })
})

function persistApprovalWait(job, approval, override = {}) {
  const scope = { jobId: job.id, stepId: job.steps[0].id, userId }
  const state = restoredApprovalBatch(approval.id)
  Object.assign(state.toolCalls[1], override)
  assert.ok(saveJobTurnCheckpoint({ ...scope, state }))
  return scope
}

test('a decision recorded before an old owner expires wakes exactly once without a restart', async (t) => {
  const now = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now })
  const runtime = new JobRuntime({ executeStep: async () => { assert.fail('use the restored loop fixture below') } })
  const job = createAwaitingJob('decided-during-old-lease')
  const approval = createApproval(job)
  const scope = persistApprovalWait(job, approval)
  assert.equal(claimJobExecutionLease({ jobId: job.id, ownerId: 'stopped-before-decision', now, leaseMs: 1_000 }), true)
  assert.equal(decideApproval({ userId, id: approval.id, decision: 'approve' }).ok, true)
  assert.equal(runtime.resumeAfterApproval(job.id, { userId, stepId: scope.stepId, approvalId: approval.id }).status, 'awaiting_approval')
  assert.deepEqual(runtime.recoverParkedApprovals(), [])
  t.mock.timers.setTime(now + 1_000)
  runtime.activeControllers.set(job.id, new AbortController())
  try {
    assert.deepEqual(runtime.recoverParkedApprovals(), [], 'do not reuse a lease while a local executor is still unwinding')
  } finally {
    runtime.activeControllers.delete(job.id)
  }
  assert.deepEqual(runtime.recoverParkedApprovals().map(({ id }) => id), [job.id])
  assert.deepEqual(runtime.recoverParkedApprovals(), [])
  const recovered = runtime.getJob(job.id, { userId })
  assert.equal(recovered.status, 'queued')
  assert.equal(recovered.steps[0].status, 'queued')
  assert.equal(recovered.events.filter((event) => event.code === 'JOB_APPROVAL_RECOVERED').length, 1)

  let executions = 0
  await runToolsLoop({
    job, step: job.steps[0], messages: [], enableToolHooks: false,
    loadCheckpoint: async () => getJobTurnCheckpoint(scope),
    saveCheckpoint: async (state) => saveJobTurnCheckpoint({ ...scope, state }),
    requestToolApproval: async () => { assert.fail('a second approval must not be created') },
    executeTool: async () => { executions += 1; return { ok: true, stdout: 'fixture only' } },
    runModel: async () => ({ content: 'Fixture finished.', toolCalls: [] }),
  })
  assert.equal(executions, 1)
  assert.deepEqual(listPendingApprovals({ userId, status: 'all' }).filter((row) => row.jobId === job.id).map((row) => row.id), [approval.id])
  updateJob(job.id, { status: 'completed', progress: 100, finishedAt: Date.now() })
})

test('a closed approval with no matching checkpoint does not silently rerun its job', () => {
  const runtime = new JobRuntime({ executeStep: async () => { assert.fail('must not dispatch') } })
  const job = createAwaitingJob('decision-without-checkpoint')
  const approval = createApproval(job)
  assert.equal(decideApproval({ userId, id: approval.id, decision: 'approve' }).ok, true)
  runtime.recoverParkedApprovals()
  const recovered = runtime.getJob(job.id, { userId })
  assert.equal(recovered.status, 'failed')
  assert.equal(recovered.events.at(-1)?.code, 'JOB_APPROVAL_CHECKPOINT_UNVERIFIED')
})

test('recovery wakes only the request recorded when the job parked, not a later unrelated decision', () => {
  const runtime = new JobRuntime({ executeStep: async () => { assert.fail('must not dispatch') } })
  const job = createAwaitingJob('parked-exact-approval')
  const original = createApproval(job)
  persistApprovalWait(job, original)
  appendJobEvent({
    jobId: job.id, stepId: job.steps[0].id, type: 'awaiting_approval', code: 'JOB_AWAITING_APPROVAL',
    payload: { approvalId: original.id },
  })
  const later = createApproval(job)
  assert.equal(decideApproval({ userId, id: later.id, decision: 'approve' }).ok, true)
  assert.equal(runtime.resumeAfterApproval(job.id, { userId, approvalId: later.id }).status, 'awaiting_approval')
  assert.deepEqual(runtime.recoverParkedApprovals(), [])
  assert.equal(decideApproval({ userId, id: original.id, decision: 'approve' }).ok, true)
  assert.deepEqual(runtime.recoverParkedApprovals().map(({ id }) => id), [job.id])
  const recovered = runtime.getJob(job.id, { userId })
  assert.equal(recovered.events.at(-1)?.payload?.approvalId, original.id)
  updateJob(job.id, { status: 'completed', progress: 100, finishedAt: Date.now() })
})

test('an approval does not authorize relaunching a call already marked executing', () => {
  const runtime = new JobRuntime({ executeStep: async () => { assert.fail('must not dispatch') } })
  const job = createAwaitingJob('decision-with-unknown-effect')
  const approval = createApproval(job)
  const scope = persistApprovalWait(job, approval, { checkpointStatus: 'executing' })
  assert.equal(decideApproval({ userId, id: approval.id, decision: 'approve' }).ok, true)
  const recovered = runtime.resumeAfterApproval(job.id, { userId, approvalId: approval.id })
  assert.equal(recovered.status, 'failed')
  assert.equal(recovered.events.at(-1)?.code, 'JOB_APPROVAL_CHECKPOINT_UNVERIFIED')
  assert.equal(getJobTurnCheckpoint(scope).state.toolCalls[1].checkpointStatus, 'executing', 'retain the unknown outcome for review')
  assert.deepEqual(runtime.recoverParkedApprovals(), [])
})

test('startup recovery requeues an awaiting job whose durable approval is already decided', () => {
  const job = createAwaitingJob('approval-decided-before-restart')
  const approval = createApproval(job)
  persistApprovalWait(job, approval)
  assert.equal(decideApproval({ userId, id: approval.id, decision: 'approve' }).ok, true)

  const runtime = new JobRuntime({ executeStep: async () => ({ ok: true, output: { text: 'done' } }) })
  const recovered = runtime.getJob(job.id, { userId })
  assert.equal(recovered.status, 'queued')
  assert.equal(recovered.steps[0].status, 'queued')
  assert.ok(recovered.events.some((event) => event.type === 'approval_recovered'))

  // Keep this fixture out of subsequent recovery scans in the same process.
  updateJob(job.id, { status: 'completed', progress: 100, finishedAt: Date.now() })
})

test('a decision made after restart requeues the job when no in-memory waiter exists', () => {
  const job = createAwaitingJob('approval-decided-after-restart')
  const approval = createApproval(job)
  persistApprovalWait(job, approval)
  const runtime = new JobRuntime({ executeStep: async () => ({ ok: true, output: { text: 'done' } }) })
  assert.equal(runtime.getJob(job.id, { userId }).status, 'awaiting_approval')

  assert.equal(decideApproval({ userId, id: approval.id, decision: 'approve' }).ok, true)
  const resumed = runtime.resumeAfterApproval(job.id, { userId, stepId: job.steps[0].id })
  assert.equal(resumed.status, 'queued')
  assert.equal(resumed.steps[0].status, 'queued')
  assert.ok(resumed.events.some((event) => event.type === 'approval_recovered'))

  updateJob(job.id, { status: 'completed', progress: 100, finishedAt: Date.now() })
})

test('the resumed tool call consumes its original approval without creating another row', async () => {
  const job = createAwaitingJob('approval-resume-original')
  const approval = createApproval(job)
  assert.equal(decideApproval({ userId, id: approval.id, decision: 'approve' }).ok, true)
  let checkpoint = {
    messages: [
      { role: 'user', content: 'inspect' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'approved-call',
          type: 'function',
          function: { name: 'bash_exec', arguments: '{"command":"git status"}' },
        }],
      },
    ],
    toolCalls: [{
      id: 'approved-call',
      name: 'bash_exec',
      args: { command: 'git status' },
      argumentsText: '{"command":"git status"}',
      parseError: null,
      checkpointStatus: 'awaiting_approval',
      checkpointApprovalId: approval.id,
    }],
    artifactIds: [],
    iterations: 0,
  }
  let executeCount = 0
  const result = await runToolsLoop({
    job,
    step: job.steps[0],
    messages: [],
    loadCheckpoint: async () => ({ state: checkpoint }),
    saveCheckpoint: async (state) => {
      checkpoint = structuredClone(state)
      return { state: checkpoint }
    },
    executeTool: async ({ args }) => {
      executeCount += 1
      assert.equal(args.command, 'git status')
      return { ok: true, stdout: 'clean' }
    },
    runModel: async () => ({ content: 'done', toolCalls: [] }),
  })

  assert.equal(result.text, 'done')
  assert.equal(executeCount, 1)
  const approvals = listPendingApprovals({ userId, status: 'all' })
    .filter((item) => item.jobId === job.id)
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].id, approval.id)
})

function restoredApprovalBatch(approvalId, status = 'awaiting_approval') {
  const completed = { id: 'completed-sibling', name: 'bash_exec', args: { command: 'pwd' },
    checkpointStatus: 'completed', checkpointResult: { ok: true, stdout: 'fixture only' } }
  const awaiting = { id: 'awaiting-sibling', name: 'bash_exec', args: { command: 'git status' },
    checkpointStatus: status, checkpointApprovalId: approvalId }
  const toolCalls = [completed, awaiting].map((call) => ({ ...call, argumentsText: JSON.stringify(call.args), parseError: null }))
  return {
    messages: [
      { role: 'user', content: 'Inspect the fixture.' },
      { role: 'assistant', content: null, tool_calls: toolCalls.map((call) => ({
        id: call.id, type: 'function', function: { name: call.name, arguments: call.argumentsText },
      })) },
      { role: 'tool', tool_call_id: completed.id, content: JSON.stringify(completed.checkpointResult) },
    ],
    toolCalls, artifactIds: [], iterations: 0,
  }
}

test('a cold resumed read edited at approval is durable before dispatch, and denial never dispatches', async () => {
  for (const decision of ['edit', 'deny']) {
    const job = createAwaitingJob(`checkpoint-before-approved-dispatch-${decision}`)
    const approval = createApproval(job)
    const editedArgs = { command: 'fixture_only_never_spawned', cwd: process.env.YMA_TEST_DEFAULT_OUTPUT_DIR }
    assert.equal(decideApproval({ userId, id: approval.id, decision, ...(decision === 'edit' ? { editedArgs } : {}) }).ok, true)
    let checkpoint = restoredApprovalBatch(approval.id)
    const attempts = []
    const result = await runToolsLoop({
      job, step: job.steps[0], messages: [], enableToolHooks: false,
      loadCheckpoint: async () => ({ state: checkpoint }),
      saveCheckpoint: async (state) => { checkpoint = structuredClone(state); return true },
      executeTool: async ({ args, toolCallId }) => {
        attempts.push({ args, toolCallId, persisted: checkpoint.toolCalls.find((call) => call.id === toolCallId) })
        return { ok: false, code: 'fixture_not_executed', error: 'No shell ran', retryable: false }
      },
      runModel: async () => ({ content: 'Fixture stopped.', toolCalls: [] }),
    })
    if (decision === 'deny') {
      assert.deepEqual(attempts, [])
      assert.equal(result.code, 'approval_denied')
      continue
    }
    assert.deepEqual(attempts.map(({ toolCallId }) => toolCallId), ['awaiting-sibling'])
    const [{ args, persisted }] = attempts
    assert.deepEqual(args, editedArgs)
    assert.equal(persisted?.checkpointApprovalId, approval.id)
    assert.equal(persisted?.checkpointStatus, 'executing')
    assert.equal(persisted?.checkpointReadOnly, false)
    assert.deepEqual(persisted?.checkpointExecutionArgs, editedArgs)
  }
})

test('a restored read with an approval ID but no awaiting status uses durable dispatch', async () => {
  const job = createAwaitingJob('checkpoint-incomplete-approval-marker')
  const approval = createApproval(job)
  assert.equal(decideApproval({ userId, id: approval.id, decision: 'approve' }).ok, true)
  let checkpoint = restoredApprovalBatch(approval.id, 'pending')
  const attempts = []
  await runToolsLoop({
    job, step: job.steps[0], messages: [], enableToolHooks: false,
    loadCheckpoint: async () => ({ state: checkpoint }),
    saveCheckpoint: async (state) => { checkpoint = structuredClone(state); return true },
    requestToolApproval: async ({ args }) => ({ proceed: true, args }),
    executeTool: async ({ toolCallId }) => {
      attempts.push({ toolCallId, status: checkpoint.toolCalls.find((call) => call.id === toolCallId)?.checkpointStatus })
      return { ok: true, content: 'Read fixture.' }
    },
    runModel: async () => ({ content: 'Fixture stopped.', toolCalls: [] }),
  })
  assert.deepEqual(attempts, [{ toolCallId: 'awaiting-sibling', status: 'executing' }])
})

test('a resumed edited approval executes and verifies only the edited target', async () => {
  const job = createAwaitingJob('approval-resume-edited')
  const approval = createPendingApproval({
    userId,
    origin: 'job',
    jobId: job.id,
    stepId: job.steps[0].id,
    toolName: 'bash_exec',
    args: { command: 'rm -rf /' },
    risk: 'high',
    reason: 'shell',
    expiresAt: Date.now() + 60_000,
  })
  assert.equal(decideApproval({
    userId,
    id: approval.id,
    decision: 'edit',
    editedArgs: { command: 'echo safe > approval-safe.txt', cwd: '/tmp' },
  }).ok, true)

  let checkpoint = {
    messages: [
      { role: 'user', content: 'run the approved command' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'edited-call',
          type: 'function',
          function: { name: 'bash_exec', arguments: '{"command":"rm -rf /"}' },
        }],
      },
    ],
    toolCalls: [{
      id: 'edited-call',
      name: 'bash_exec',
      args: { command: 'rm -rf /' },
      argumentsText: '{"command":"rm -rf /"}',
      parseError: null,
      checkpointStatus: 'awaiting_approval',
      checkpointApprovalId: approval.id,
    }],
    artifactIds: [],
    iterations: 0,
  }
  const executed = []
  let modelCalls = 0
  const result = await runToolsLoop({
    job,
    step: job.steps[0],
    messages: [],
    loadCheckpoint: async () => ({ state: checkpoint }),
    saveCheckpoint: async (state) => {
      checkpoint = structuredClone(state)
      return { state: checkpoint }
    },
    executeTool: async ({ name, args }) => {
      executed.push({ name, args })
      return { ok: true, content: name === 'read_file' ? 'safe' : undefined }
    },
    runModel: async () => {
      modelCalls += 1
      if (modelCalls === 1) {
        return {
          content: '',
          toolCalls: [{
            id: 'verify-edited-target',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/tmp/approval-safe.txt"}' },
          }],
        }
      }
      return { content: 'edited command verified', toolCalls: [] }
    },
  })

  assert.equal(result.text, 'edited command verified')
  assert.deepEqual(executed, [
    { name: 'bash_exec', args: { command: 'echo safe > approval-safe.txt', cwd: '/tmp' } },
    { name: 'read_file', args: { path: '/tmp/approval-safe.txt', offset: 0, limit: 0 } },
  ])
  assert.equal(executed.some(({ args }) => args.command === 'rm -rf /'), false)
})
