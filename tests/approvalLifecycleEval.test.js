/**
 * End-to-end interactive approval lifecycle eval over the real loop + SQLite
 * approval store + real workspace disk executor (`executeServerTool`).
 *
 * Covers the non-bypass interactive paths not exercised by the bypass live suite:
 *   1. normal mode -> user approves real edit_file (disk untouched until approve)
 *   2. normal mode -> user denies write_file (zero disk mutation, batch tail skipped, clean stop)
 *   3. normal mode -> user denies bash_exec with steering note -> graceful recovery
 *   4. normal mode -> turn aborted mid-approval wait -> prompt AbortError + DB cancelled
 *   5. acceptEdits mode -> edit_file auto-approved on disk, bash_exec still requires approval
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-approval-lifecycle-data-'))
const TMP_WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-approval-lifecycle-ws-'))
const PREV_ENV = {
  APP_DATA_DIR: process.env.APP_DATA_DIR,
  APPROVAL_MODE: process.env.APPROVAL_MODE,
  WORKSPACE_FS_ENABLED: process.env.WORKSPACE_FS_ENABLED,
  WORKSPACE_SHELL_ENABLED: process.env.WORKSPACE_SHELL_ENABLED,
  WORKSPACE_SHARED_TRUSTED: process.env.WORKSPACE_SHARED_TRUSTED,
  WORKSPACE_ROOT: process.env.WORKSPACE_ROOT,
}
process.env.APP_DATA_DIR = TMP_DATA_DIR
process.env.APPROVAL_MODE = 'all'
process.env.WORKSPACE_FS_ENABLED = '1'
process.env.WORKSPACE_SHELL_ENABLED = '1'
process.env.WORKSPACE_SHARED_TRUSTED = '1'
process.env.WORKSPACE_ROOT = TMP_WORKSPACE

const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { _resetWaiters } = await import('../server/services/approvalGate.js')
const { decideApprovalRequest } = await import('../server/services/approvalDecisionService.js')
const { getPendingApproval, listPendingApprovals } = await import('../server/services/approvalStore.js')
const { setApprovalMode } = await import('../server/services/approvalSettingsStore.js')
const { createJob } = await import('../server/services/jobStore.js')
const { closeDb } = await import('../server/db.js')
const { issueTestSession } = await import('./helpers/testAuth.js')

function spec(name) {
  const found = SERVER_TOOL_SPECS.find((item) => item?.function?.name === name)
  assert.ok(found, `missing tool spec: ${name}`)
  return found
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  }
}

function setupUser(tag, mode = 'normal') {
  const session = issueTestSession({ email: `approval-lifecycle-${tag}-${process.pid}@example.com` })
  setApprovalMode({ userId: session.userId, mode })
  const jobId = `job-approval-lifecycle-${tag}-${process.pid}`
  createJob({ id: jobId, userId: session.userId, title: `lifecycle ${tag}`, prompt: 'approval test', status: 'running' })
  return { userId: session.userId, jobId }
}

const CORE_SPECS = [spec('read_file'), spec('edit_file'), spec('write_file'), spec('bash_exec')]

test.beforeEach(() => {
  _resetWaiters()
})

test.after(() => {
  _resetWaiters()
  try { closeDb() } catch { /* already closed */ }
  for (const [key, value] of Object.entries(PREV_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(TMP_DATA_DIR, { recursive: true, force: true })
  fs.rmSync(TMP_WORKSPACE, { recursive: true, force: true })
})

test('normal mode: edit_file parks in SQLite until approved, then mutates and verifies on disk', async () => {
  const { userId, jobId } = setupUser('approve', 'normal')
  const filePath = path.join(TMP_WORKSPACE, 'approve-target.js')
  fs.writeFileSync(filePath, 'export const version = 1\n', 'utf8')

  const pendingEvents = []
  const resolvedEvents = []
  let modelTurns = 0

  const result = await runToolsLoop({
    loopPolicyMode: 'light',
    approvalOrigin: 'chat',
    approvalSessionId: 'sess-approve',
    job: { id: jobId, userId, origin: 'chat', prompt: 'Update version in approve-target.js from 1 to 2.' },
    step: { id: 'step-approve', kind: 'chat' },
    messages: [{ role: 'user', content: 'Update version in approve-target.js from 1 to 2.' }],
    toolSpecs: CORE_SPECS,
    enableToolHooks: false,
    onApprovalPending: async (approval) => {
      pendingEvents.push(approval)
      assert.equal(approval.toolName, 'edit_file')
      assert.equal(approval.status, 'pending')
      assert.equal(
        fs.readFileSync(filePath, 'utf8'),
        'export const version = 1\n',
        'file on disk must remain untouched before user approves',
      )
      setImmediate(() => {
        decideApprovalRequest({ userId, id: approval.id, decision: 'approve' })
      })
    },
    onApprovalResolved: async (gate) => {
      resolvedEvents.push(gate)
    },
    runModel: async () => {
      modelTurns += 1
      if (modelTurns === 1) {
        return { content: '', toolCalls: [toolCall('call-read-1', 'read_file', { path: 'approve-target.js' })] }
      }
      if (modelTurns === 2) {
        return {
          content: '',
          toolCalls: [toolCall('call-edit-1', 'edit_file', {
            path: 'approve-target.js',
            old_string: 'export const version = 1',
            new_string: 'export const version = 2',
          })],
        }
      }
      return { content: 'Updated approve-target.js version to 2.', toolCalls: [] }
    },
  })

  assert.notEqual(
    result.incomplete,
    true,
    `expected clean recovery after steered denial, got ${JSON.stringify({ code: result.code, reason: result.reason, text: result.text })}`,
  )
  assert.equal(pendingEvents.length, 1)
  assert.equal(resolvedEvents.length, 1)
  assert.equal(resolvedEvents[0].proceed, true)
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'export const version = 2\n')
  assert.equal(listPendingApprovals({ userId, status: 'pending' }).length, 0)
  assert.equal(getPendingApproval({ userId, id: pendingEvents[0].id }).status, 'approved')
})

test('normal mode: user denial prevents disk write, skips trailing batch calls, and stops cleanly', async () => {
  const { userId, jobId } = setupUser('deny', 'normal')
  const blockedFile = path.join(TMP_WORKSPACE, 'denied-write.txt')
  const skippedFile = path.join(TMP_WORKSPACE, 'skipped-shell.txt')

  const pendingEvents = []
  const completedTools = []
  let modelTurns = 0

  const result = await runToolsLoop({
    loopPolicyMode: 'light',
    approvalOrigin: 'chat',
    approvalSessionId: 'sess-deny',
    job: { id: jobId, userId, origin: 'chat', prompt: 'Create denied-write.txt and run follow-up script.' },
    step: { id: 'step-deny', kind: 'chat' },
    messages: [{ role: 'user', content: 'Create denied-write.txt and run follow-up script.' }],
    toolSpecs: CORE_SPECS,
    enableToolHooks: false,
    onToolCompleted: async (entry) => {
      completedTools.push(entry)
    },
    onApprovalPending: async (approval) => {
      pendingEvents.push(approval)
      setImmediate(() => {
        decideApprovalRequest({ userId, id: approval.id, decision: 'deny' })
      })
    },
    runModel: async () => {
      modelTurns += 1
      return {
        content: '',
        toolCalls: [
          toolCall('call-write-denied', 'write_file', { path: 'denied-write.txt', content: 'blocked\n' }),
          toolCall('call-shell-skipped', 'bash_exec', {
            command: 'node -e "require(\'node:fs\').writeFileSync(\'skipped-shell.txt\', \'bad\')"',
          }),
        ],
      }
    },
  })

  assert.equal(modelTurns, 1, 'must not make another model call after an unsteered user refusal')
  assert.equal(pendingEvents.length, 1, 'trailing bash_exec must not prompt the user after write_file was denied')
  assert.equal(fs.existsSync(blockedFile), false)
  assert.equal(fs.existsSync(skippedFile), false)
  assert.equal(result.incomplete, true)
  assert.equal(result.code, 'approval_denied')
  assert.equal(getPendingApproval({ userId, id: pendingEvents[0].id }).status, 'denied')
  assert.equal(completedTools.length, 2)
  assert.equal(completedTools[0].result.code, 'approval_denied')
  assert.equal(completedTools[1].result.code, 'tool_execution_skipped')
})

test('normal mode: user denial with steering note hands denial + note back to model for honest recovery', async () => {
  const { userId, jobId } = setupUser('deny-recover', 'normal')
  const pkgPath = path.join(TMP_WORKSPACE, 'recover-pkg.json')
  const forbiddenArtifact = path.join(TMP_WORKSPACE, 'never-deployed.txt')
  fs.writeFileSync(pkgPath, JSON.stringify({ name: 'demo', version: '1.2.3' }, null, 2), 'utf8')

  const steering = { queued: false, claimed: false }
  const seenPrompts = []
  let modelTurns = 0

  const result = await runToolsLoop({
    loopPolicyMode: 'light',
    approvalOrigin: 'chat',
    approvalSessionId: 'sess-deny-recover',
    job: { id: jobId, userId, origin: 'chat', prompt: 'Deploy and report the package version.' },
    step: { id: 'step-deny-recover', kind: 'chat' },
    messages: [{ role: 'user', content: 'Deploy and report the package version.' }],
    toolSpecs: CORE_SPECS,
    enableToolHooks: false,
    claimSteering: async () => {
      if (!steering.queued || steering.claimed) return { leaseId: null, messages: [] }
      steering.claimed = true
      return {
        leaseId: 'steer-after-deny',
        messages: [{ id: 'msg-steer-1', content: 'Skip the shell command; just read recover-pkg.json and tell me the version.' }],
      }
    },
    beforeFinalCompletion: async () => (
      steering.queued && !steering.claimed ? { closed: false, reason: 'pending' } : { closed: true }
    ),
    onApprovalPending: async (approval) => {
      setImmediate(() => {
        steering.queued = true
        decideApprovalRequest({ userId, id: approval.id, decision: 'deny' })
      })
    },
    runModel: async ({ messages }) => {
      modelTurns += 1
      seenPrompts.push(JSON.stringify(messages))
      if (modelTurns === 1) {
        return {
          content: '',
          toolCalls: [toolCall('call-deploy-denied', 'bash_exec', {
            command: 'node -e "require(\'node:fs\').writeFileSync(\'never-deployed.txt\', \'bad\')"',
          })],
        }
      }
      if (modelTurns === 2) {
        return {
          content: '',
          toolCalls: [toolCall('call-read-pkg', 'read_file', { path: 'recover-pkg.json' })],
        }
      }
      return { content: 'Skipped the denied shell command. recover-pkg.json version is 1.2.3.', toolCalls: [] }
    },
  })

  assert.notEqual(
    result.incomplete,
    true,
    `expected clean recovery after steered denial, got ${JSON.stringify({ code: result.code, reason: result.reason, text: result.text })}`,
  )
  assert.equal(fs.existsSync(forbiddenArtifact), false, 'denied bash_exec must never execute')
  assert.equal(modelTurns, 3)
  assert.match(seenPrompts[1], /approval_denied/u)
  assert.match(seenPrompts[1], /Skip the shell command/u)
  assert.match(result.text, /1\.2\.3/u)
})

test('normal mode: aborting mid-approval wait cancels SQLite approval promptly with zero execution', async () => {
  const { userId, jobId } = setupUser('cancel-wait', 'normal')
  const forbiddenFile = path.join(TMP_WORKSPACE, 'cancelled-mid-wait.txt')
  const controller = new AbortController()
  let pendingId = null

  const startedAt = Date.now()
  await assert.rejects(
    runToolsLoop({
      loopPolicyMode: 'light',
      approvalOrigin: 'chat',
      approvalSessionId: 'sess-cancel',
      signal: controller.signal,
      job: { id: jobId, userId, origin: 'chat', prompt: 'Run a shell command.' },
      step: { id: 'step-cancel', kind: 'chat' },
      messages: [{ role: 'user', content: 'Run a shell command.' }],
      toolSpecs: CORE_SPECS,
      enableToolHooks: false,
      onApprovalPending: async (approval) => {
        pendingId = approval.id
        assert.equal(getPendingApproval({ userId, id: approval.id }).status, 'pending')
        setImmediate(() => controller.abort())
      },
      runModel: async () => ({
        content: '',
        toolCalls: [toolCall('call-cancel-shell', 'bash_exec', {
          command: 'node -e "require(\'node:fs\').writeFileSync(\'cancelled-mid-wait.txt\', \'bad\')"',
        })],
      }),
    }),
    (err) => err?.name === 'AbortError' || err?.code === 'turn_cancelled',
  )

  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 3000, `mid-approval abort should settle promptly, took ${elapsedMs}ms`)
  assert.ok(pendingId, 'approval must have been created before abort')
  assert.equal(getPendingApproval({ userId, id: pendingId }).status, 'cancelled')
  assert.equal(listPendingApprovals({ userId, status: 'pending' }).length, 0)
  assert.equal(fs.existsSync(forbiddenFile), false)
})

test('acceptEdits mode: edit_file auto-approves on disk while bash_exec still requires interactive approval', async () => {
  const { userId, jobId } = setupUser('accept-edits', 'acceptEdits')
  const configFile = path.join(TMP_WORKSPACE, 'accept-edits-config.js')
  fs.writeFileSync(configFile, 'export const retries = 1\n', 'utf8')

  const pendingTools = []
  let modelTurns = 0

  const result = await runToolsLoop({
    loopPolicyMode: 'light',
    approvalOrigin: 'chat',
    approvalSessionId: 'sess-accept-edits',
    job: { id: jobId, userId, origin: 'chat', prompt: 'Update retries to 3 and run a node check.' },
    step: { id: 'step-accept-edits', kind: 'chat' },
    messages: [{ role: 'user', content: 'Update retries to 3 and run a node check.' }],
    toolSpecs: CORE_SPECS,
    enableToolHooks: false,
    onApprovalPending: async (approval) => {
      pendingTools.push(approval.toolName)
      setImmediate(() => {
        decideApprovalRequest({ userId, id: approval.id, decision: 'approve' })
      })
    },
    runModel: async () => {
      modelTurns += 1
      if (modelTurns === 1) {
        return { content: '', toolCalls: [toolCall('ae-read', 'read_file', { path: 'accept-edits-config.js' })] }
      }
      if (modelTurns === 2) {
        return {
          content: '',
          toolCalls: [toolCall('ae-edit', 'edit_file', {
            path: 'accept-edits-config.js',
            old_string: 'export const retries = 1',
            new_string: 'export const retries = 3',
          })],
        }
      }
      if (modelTurns === 3) {
        return {
          content: '',
          toolCalls: [toolCall('ae-shell', 'bash_exec', {
            command: 'node -e "console.log(\'accept-edits-shell-ok\')"',
          })],
        }
      }
      if (modelTurns === 4) {
        return {
          content: '',
          toolCalls: [toolCall('ae-verify', 'read_file', { path: 'accept-edits-config.js' })],
        }
      }
      return { content: 'Updated retries to 3 and ran verification command.', toolCalls: [] }
    },
  })

  assert.notEqual(
    result.incomplete,
    true,
    `expected clean recovery after steered denial, got ${JSON.stringify({ code: result.code, reason: result.reason, text: result.text })}`,
  )
  assert.equal(fs.readFileSync(configFile, 'utf8'), 'export const retries = 3\n')
  assert.deepEqual(pendingTools, ['bash_exec'], 'edit_file must auto-approve; only bash_exec should prompt')
  assert.equal(listPendingApprovals({ userId, status: 'pending' }).length, 0)
})
