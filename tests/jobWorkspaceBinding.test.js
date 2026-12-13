import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import '../scripts/testEnvironment.mjs'
import { closeDb, getDb } from '../server/db.js'
import { JobRuntime, createDefaultExecuteStep } from '../server/services/jobRuntime.js'
import { getJob } from '../server/services/jobStore.js'
import { decideApprovalRequest } from '../server/services/approvalDecisionService.js'
import { listPendingApprovals } from '../server/services/approvalStore.js'
import { setApprovalMode } from '../server/services/approvalSettingsStore.js'
import { executeServerTool } from '../server/services/toolLoopHeuristics.js'
import { resolveForShellCwd } from '../server/adapters/fsShellSupport.js'
import {
  getDefaultOutputDirectory,
  getScopedTurnProjectDirectory,
  grantLocalPath,
  revokeLocalPath,
  setDefaultOutputDirectory,
} from '../server/services/localFileAccessService.js'
import { assertJobWorkspaceBinding, createJobWorkspaceBinding } from '../server/services/jobWorkspaceBinding.js'
import { setWorkspaceTrust } from '../server/services/workspaceTrustService.js'
import { issueTestSession } from './helpers/testAuth.js'

const modelBindingResolver = () => ({
  providerId: null, modelName: 'workspace-fixture', configRevision: null,
  env: { MODEL_BASE_URL: 'http://127.0.0.1:1/v1', MODEL_NAME: 'workspace-fixture' },
})
const workStep = { kind: 'execute', title: 'Write the fixture' }
const planStep = { kind: 'plan', title: 'Review the fixture plan' }

function fixture() {
  const { userId } = issueTestSession()
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'job-workspace-'))
  const a = path.join(root, 'A')
  const b = path.join(root, 'B')
  fs.mkdirSync(a)
  fs.mkdirSync(b)
  return { userId, a: fs.realpathSync(a), b: fs.realpathSync(b) }
}

function grantTrusted(userId, rootPath, now = Date.now()) {
  const grant = grantLocalPath({ userId, rootPath, accessMode: 'read_write', now })
  setWorkspaceTrust({ userId, rootPath, trusted: true, confirmation: 'TRUST_WORKSPACE_CONFIG' })
  return grant
}

test.after(closeDb)

test('an additional persistent grant does not displace a live bypass binding', () => {
  const { userId, a } = fixture()
  setApprovalMode({ userId, mode: 'bypass' })
  setWorkspaceTrust({ userId, rootPath: a, trusted: true, confirmation: 'TRUST_WORKSPACE_CONFIG' })
  const workspaceBinding = createJobWorkspaceBinding({ userId, workspacePath: a })
  assert.equal(workspaceBinding.project.authority, 'bypass')
  grantTrusted(userId, a)
  assert.doesNotThrow(() => assertJobWorkspaceBinding({ userId, workspaceBinding }))
  setApprovalMode({ userId, mode: 'normal' })
  assert.throws(() => assertJobWorkspaceBinding({ userId, workspaceBinding }), { code: 'JOB_WORKSPACE_UNAVAILABLE' })
})

test('generated Job uses its original default through planning, plan approval, cold recovery and file delivery', async () => {
  const { userId, a, b } = fixture()
  setDefaultOutputDirectory({ userId, rootPath: a })
  let planningScope
  const first = new JobRuntime({
    modelBindingResolver,
    planner: async (prompt) => {
      await Promise.resolve()
      planningScope = [getScopedTurnProjectDirectory({ userId }), getDefaultOutputDirectory({ userId })]
      return { title: prompt, steps: [planStep, workStep] }
    },
    executeStep: async ({ step }) => {
      assert.equal(step.kind, 'plan')
      return { ok: true, output: { text: 'Plan ready' } }
    },
  })
  const job = await first.createJob('Write fixture files and a DOCX', { userId, requirePlanApproval: true })
  assert.deepEqual(planningScope, [a, a])
  assert.equal(await first.runOneTick(), true)
  assert.equal(first.getJob(job.id, { userId }).status, 'waiting')
  await first.shutdown()
  setDefaultOutputDirectory({ userId, rootPath: b })
  closeDb()

  const restarted = new JobRuntime({
    modelBindingResolver,
    executeStep: async ({ job: current, step }) => {
      if (step.kind === 'execute') {
        assert.equal(getScopedTurnProjectDirectory({ userId }), a)
        assert.equal(resolveForShellCwd('', { userId }).fullPath, a)
        const write = await executeServerTool({
          name: 'write_file', args: { path: 'result.txt', content: 'from A' }, job: current, step,
        })
        assert.equal(write.ok, true, JSON.stringify(write))
        const artifact = await executeServerTool({
          name: 'create_docx', args: { title: 'Fixture report', paragraphs: [{ text: 'for A' }] },
          job: current, step, allowedArtifactTools: new Set(['create_docx']), requiresLocalArtifactDelivery: true,
        })
        assert.equal(artifact.ok, true, JSON.stringify(artifact))
        assert.equal(path.dirname(artifact.outputPath), a)
        assert.equal(fs.statSync(artifact.outputPath).isFile(), true)
      }
      return { ok: true, output: { text: `${step.kind} complete` } }
    },
  })
  assert.equal(restarted.getJob(job.id, { userId }).projectDirectory, a)
  assert.equal(restarted.approvePlan(job.id, { userId }).approved, true)
  await restarted.drain()
  assert.equal(fs.readFileSync(path.join(a, 'result.txt'), 'utf8'), 'from A')
  assert.deepEqual(fs.readdirSync(b), [])
  assert.equal(restarted.getJob(job.id, { userId }).status, 'completed')
})

test('structured Job pins an explicit directory and rejects a replaced directory on the same path', async () => {
  const { userId, a, b } = fixture()
  grantTrusted(userId, a)
  setDefaultOutputDirectory({ userId, rootPath: b })
  let guardScope
  const runtime = new JobRuntime({
    modelBindingResolver,
    taskPlanGuard: async () => { guardScope = getScopedTurnProjectDirectory({ userId }); return {} },
    executeStep: async () => assert.fail('a replaced workspace must block before execution'),
  })
  const job = await runtime.createPlan({ userId, title: 'Structured fixture', steps: [workStep], workspacePath: a })
  assert.equal(guardScope, a)
  assert.equal(job.defaultOutputDirectory, a)
  fs.renameSync(a, `${a}-original`)
  fs.mkdirSync(a)
  assert.equal(await runtime.runOneTick(), true)
  const blocked = runtime.getJob(job.id, { userId })
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.events.at(-1).payload.code, 'JOB_WORKSPACE_UNAVAILABLE')
  assert.deepEqual(fs.readdirSync(a), [])
  assert.deepEqual(fs.readdirSync(b), [])
})

test('latest authorized default is captured once and invalid grant cannot be replaced by another user or parent grant', async () => {
  const { userId, a, b } = fixture()
  const original = grantTrusted(userId, a, 1)
  const runtime = new JobRuntime({
    modelBindingResolver,
    planner: (prompt) => ({ title: prompt, steps: [workStep] }),
    executeStep: async () => assert.fail('a revoked workspace must block before execution'),
  })
  const job = await runtime.createJob('Pin the currently authorized project', { userId })
  assert.equal(job.projectDirectory, a)
  grantTrusted(userId, b, 2)
  const pinned = getJob(job.id, { userId })
  assert.doesNotThrow(() => assertJobWorkspaceBinding(pinned))
  const { userId: otherUser } = issueTestSession()
  grantTrusted(otherUser, a)
  grantTrusted(userId, path.dirname(a), 3)
  assert.throws(() => assertJobWorkspaceBinding({ ...pinned, userId: otherUser }), { code: 'JOB_WORKSPACE_UNAVAILABLE' })
  assert.equal(revokeLocalPath({ userId, id: original.id }), true)
  assert.equal(await runtime.runOneTick(), true)
  assert.equal(runtime.getJob(job.id, { userId }).events.at(-1).payload.code, 'JOB_WORKSPACE_UNAVAILABLE')
  assert.equal(runtime.getJob(job.id, { userId: otherUser }), null)
  assert.deepEqual(fs.readdirSync(b), [])
})

test('approval held in a live Job is not authority to write after its pinned grant was revoked', { timeout: 15_000 }, async (t) => {
  const { userId, a, b } = fixture()
  setApprovalMode({ userId, mode: 'normal' })
  const grant = grantTrusted(userId, a)
  let modelCalls = 0
  const runtime = new JobRuntime({
    modelBindingResolver,
    planner: (prompt) => ({ title: prompt, steps: [workStep] }),
    executeStep: createDefaultExecuteStep({
      preparePromptContext: () => ({}),
      taskEvaluator: async () => ({ verdict: 'accepted', summary: 'Mock review', issues: [] }),
      runModelWithTools: async ({ tools }) => {
        if (++modelCalls !== 1) return { content: 'Stopped.', toolCalls: [] }
        assert.ok(tools.some(({ function: spec }) => spec.name === 'write_file'))
        return { content: '', toolCalls: [{ id: 'write-fixture', type: 'function', function: {
          name: 'write_file', arguments: JSON.stringify({ path: 'result.txt', content: 'must not write' }),
        } }] }
      },
    }),
  })
  t.after(() => runtime.shutdown())
  const job = await runtime.createJob('Use write_file to create result.txt in the project', { userId, workspacePath: a })
  const tick = runtime.runOneTick()
  let pending
  for (let attempt = 0; attempt < 200 && !pending; attempt += 1) {
    pending = listPendingApprovals({ userId, status: 'pending' }).find(({ jobId }) => jobId === job.id)
    if (!pending) await delay(20)
  }
  assert.equal(pending?.toolName, 'write_file', JSON.stringify(runtime.getJob(job.id, { userId }).events))
  assert.equal(runtime.getJob(job.id, { userId }).status, 'awaiting_approval')
  setDefaultOutputDirectory({ userId, rootPath: b })
  revokeLocalPath({ userId, id: grant.id })
  assert.equal(decideApprovalRequest({ userId, id: pending.id, decision: 'approve' }).ok, true)
  await tick
  assert.equal(modelCalls, 1, 'a stale workspace must not request another model response')
  assert.equal(runtime.getJob(job.id, { userId }).events.at(-1).payload.code, 'JOB_WORKSPACE_UNAVAILABLE')
  assert.deepEqual(fs.readdirSync(a), [])
  assert.deepEqual(fs.readdirSync(b), [])
})

test('a legacy Job keeps its history but must not run against a newly authorized default', async () => {
  const { userId, b } = fixture()
  setDefaultOutputDirectory({ userId, rootPath: b })
  const runtime = new JobRuntime({
    modelBindingResolver,
    planner: (prompt) => ({ title: prompt, steps: [workStep] }),
    executeStep: async () => assert.fail('a legacy job has no trustworthy workspace'),
  })
  const job = await runtime.createJob('Historical fixture', { userId })
  getDb().prepare('UPDATE jobs SET workspace_binding_json = NULL WHERE id = ? AND user_id = ?').run(job.id, userId)
  assert.equal(await runtime.runOneTick(), true)
  const blocked = runtime.getJob(job.id, { userId })
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.projectDirectory, null)
  assert.equal(blocked.events[0].type, 'created')
  assert.equal(blocked.events.at(-1).payload.code, 'JOB_WORKSPACE_BINDING_MISSING')
  assert.deepEqual(fs.readdirSync(b), [])
})
