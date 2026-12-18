import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { closeDb, createUser } from '../server/db.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { grantLocalPath } from '../server/services/localFileAccessService.js'
import { getBuiltinSpec, getDynamicTool, registerDynamicTool } from '../server/services/toolRegistry.js'

const userId = 'deferred-builtin-owner'
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-deferred-builtin-'))
const search = getBuiltinSpec('search_tools')
const write = getBuiltinSpec('write_file')
const shell = getBuiltinSpec('bash_exec')
const catalog = [search, write, shell]
let sequence = 0

test.before(() => {
  createUser({ id: userId, email: 'deferred-builtin@example.test' })
  grantLocalPath({ userId, rootPath: directory, accessMode: 'read_write' })
})

test.after(() => {
  closeDb()
  fs.rmSync(directory, { recursive: true, force: true })
})

async function runProposal({
  name = 'write_file', args, prompt = 'Process the next item.', approvalMode = 'normal',
  toolSpecs = [search], fallbackToolSpecs = catalog, approve, restored, id = 'deferred-builtin-' + ++sequence,
  ...options
} = {}) {
  const requests = []
  const approvals = []
  const outcomes = []
  const checkpoints = []
  const result = await runToolsLoop({
    job: { id, origin: 'chat', userId, sessionId: id, prompt, userPrompt: prompt, locale: 'en' },
    step: { id, kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    toolSpecs, fallbackToolSpecs, approvalMode, approvalOrigin: 'chat', approvalSessionId: id,
    loopPolicyMode: 'guided', maxIters: 3, enableToolHooks: false,
    loadCheckpoint: async () => restored,
    saveCheckpoint: async state => { checkpoints.push(structuredClone(state)) },
    runModel: async ({ tools }) => {
      requests.push(tools.map(spec => spec.function.name))
      if (requests.length > 1 || restored) return { content: 'Done.', toolCalls: [] }
      return { content: '', toolCalls: [{
        id: 'proposal', type: 'function', function: { name, arguments: JSON.stringify(args) },
      }] }
    },
    requestToolApproval: async request => {
      approvals.push(request.toolName)
      return approve ? approve(request) : { proceed: true, approvalId: id, args: request.args }
    },
    onToolCompleted: ({ result: outcome }) => { outcomes.push(outcome) },
    ...options,
  })
  return { requests, approvals, outcomes, checkpoints, result }
}

test('a compact answer turn dispatches the exact deferred writer once through the real filesystem tool', async () => {
  const target = path.join(directory, 'first-call.txt')
  const { requests, approvals, outcomes, checkpoints } = await runProposal({
    toolSpecs: catalog, approvalMode: 'bypass', args: { path: target, content: 'saved' },
  })
  assert.equal(checkpoints[0].capabilityDecision.capabilityMode, 'answer')
  assert.ok(requests[0].includes('search_tools'))
  assert.ok(!requests[0].includes('write_file'))
  assert.equal(outcomes[0]?.ok, true, outcomes[0]?.code)
  assert.deepEqual(approvals, ['write_file'])
  assert.equal(fs.readFileSync(target, 'utf8'), 'saved')
  assert.deepEqual(checkpoints.at(-1).completionGuards.dynamicallyMountedToolNames, ['write_file'])
  assert.equal(requests[1].filter(name => name === 'write_file').length, 1)
  assert.ok(!requests[1].includes('bash_exec'))
})

test('an authorized deferred write finishes through the exact deferred readback without another discovery round', async () => {
  const target = path.join(directory, 'direct-verified.txt')
  const { requests, outcomes, checkpoints, result } = await runProposal({
    fallbackToolSpecs: [search, write, getBuiltinSpec('read_file')],
    args: { path: target, content: 'verified bytes' }, maxIters: 8,
  })
  assert.ok(!requests[0].includes('read_file'))
  assert.equal(outcomes[0].ok, true)
  assert.equal(outcomes[1]?.content, 'verified bytes', JSON.stringify(result.reason))
  assert.equal(outcomes[1].sha256, outcomes[0].sha256)
  assert.equal(outcomes.length, 2)
  assert.equal(result.incomplete, undefined)
  assert.deepEqual(checkpoints.at(-1).completionGuards.pendingMutationTargets, [])
})

test('an automatic read cannot bypass a disabled or schema-constrained deferred reader', async () => {
  const restricted = structuredClone(getBuiltinSpec('read_file'))
  restricted.function.parameters.properties.path.const = 'allowed.txt'
  for (const disabled of [true, false]) {
    const target = path.join(directory, 'restricted-read-' + disabled + '.txt')
    const { outcomes, result } = await runProposal({
      fallbackToolSpecs: [search, write, disabled ? getBuiltinSpec('read_file') : restricted],
      toolsConfig: disabled ? { disabled: ['read_file'] } : {},
      args: { path: target, content: 'private bytes' },
    })
    assert.equal(outcomes[0].ok, true)
    assert.equal(result.incomplete, true)
    assert.ok(outcomes.slice(1).every(outcome => !outcome.ok && !outcome.content))
  }
})

test('deferred calls validate the supplied schema before approval and after approval edits', async () => {
  const target = path.join(directory, 'invalid.txt')
  const restricted = structuredClone(write)
  restricted.function.parameters.properties.content.const = 'permitted'
  const options = { fallbackToolSpecs: [search, restricted] }
  const invalid = await runProposal({ ...options, args: { path: target, content: 'other' } })
  assert.equal(invalid.outcomes[0]?.code, 'tool_arguments_validation_failed')
  assert.deepEqual(invalid.approvals, [])
  const edited = await runProposal({
    ...options, args: { path: target, content: 'permitted' },
    approve: ({ args }) => ({ proceed: true, approvalId: 'edited', args: { ...args, content: 'other' } }),
  })
  assert.deepEqual(edited.approvals, ['write_file'])
  assert.equal(edited.outcomes[0]?.code, 'tool_arguments_validation_failed')
  assert.equal(fs.existsSync(target), false)
})

test('a deferred builtin uses schema defaults and honors denial before dispatch', async () => {
  const { approvals, outcomes, requests } = await runProposal({
    name: 'bash_exec', args: { command: 'echo fixture' },
    approve: ({ args }) => {
      assert.equal(args.session, 'new')
      return { proceed: false, deniedByUser: true }
    },
  })
  assert.deepEqual(approvals, ['bash_exec'])
  assert.equal(outcomes[0]?.code, 'approval_denied')
  assert.equal(requests.length, 1)
})

test('disabled, out-of-scope, read-only and unavailable writers cannot be activated by name', async () => {
  const target = path.join(directory, 'denied.txt')
  for (const [options, code] of [
    [{ toolsConfig: { disabled: ['write_file'] } }, 'tool_disabled_by_config'],
    [{ toolsConfig: { allowed: ['search_tools'] } }, 'tool_outside_allowlist'],
    [{ prompt: 'Read only. Do not modify any files.' }, 'explicit_read_only_constraint'],
    [{ approvalMode: 'plan' }, 'unknown_tool'],
    [{ intentMode: 'answer' }, 'unknown_tool'],
    [{ fallbackToolSpecs: [search] }, 'unknown_tool'],
  ]) {
    const run = await runProposal({ ...options, args: { path: target, content: 'blocked' } })
    assert.equal(run.outcomes[0]?.code, code)
    assert.deepEqual(run.approvals, [])
    assert.ok(run.requests.every(names => !names.includes('write_file')))
  }
  assert.equal(fs.existsSync(target), false)
})

test('an intent-hidden connector still requires explicit discovery', async () => {
  const name = 'slack_send_message'
  const connector = SERVER_TOOL_SPECS.find(spec => spec.function.name === name)
  const run = await runProposal({ name, args: {}, fallbackToolSpecs: [search, connector] })
  assert.deepEqual(run.approvals, [])
  assert.equal(run.outcomes[0]?.code, 'unknown_tool')
  assert.equal(run.outcomes[0]?.deferredTool, true)
  assert.ok(run.requests.every(names => !names.includes(name)))
})

test('a revoked dynamic schema with a builtin name cannot be rebound to the builtin dispatcher', async () => {
  const dispose = registerDynamicTool({ name: 'write_file', origin: 'plugin', spec: write, userId })
  const stale = getDynamicTool('write_file', { userId }).spec
  dispose()
  const run = await runProposal({
    fallbackToolSpecs: [search, stale], args: { path: path.join(directory, 'stale.txt'), content: 'blocked' },
  })
  assert.deepEqual(run.approvals, [])
  assert.equal(run.outcomes[0]?.code, 'unknown_tool')
  assert.equal(run.outcomes[0]?.deferredTool, undefined)
  assert.ok(run.requests.every(names => !names.includes('write_file')))
})

test('search and legacy restore reject a builtin shadowed by a plugin', async t => {
  const name = 'write_file'
  const restored = { completionGuards: { dynamicallyMountedToolNames: [name] } }
  const original = await runProposal({ restored })
  assert.ok(original.requests[0].includes(name))
  t.after(registerDynamicTool({ name, origin: 'plugin', spec: write, userId }))
  const found = await runProposal({
    name: 'search_tools', args: { query: 'select:write_file' },
    executeTool: async () => ({ ok: true }),
  })
  assert.deepEqual(found.outcomes[0].activatedToolNames, [])
  assert.ok(found.requests.every(names => !names.includes(name)))
  for (const spec of [write, getDynamicTool(name, { userId }).spec]) {
    const resumed = await runProposal({ restored, fallbackToolSpecs: [search, spec] })
    assert.ok(!resumed.requests[0].includes(name))
  }
  const grant = {
    type: 'directory_authorization', approved: true, path: directory, access_mode: 'read_write',
    authorization_scope: 'session', grant_id: 'fixture-grant', resource_type: 'directory', paused_sequence: 1,
  }
  const granted = await runProposal({ restored: { ...restored, directoryAuthorizationResolution: [grant] } })
  assert.ok(granted.requests[0].includes('read_file'))
  assert.ok(!granted.requests[0].includes(name))
})

test('checkpoint restore binds a discovered tool to its original registration across same-name changes', async t => {
  const name = 'write_file'
  const registration = { name, origin: 'plugin', spec: write, userId }
  const dispose = registerDynamicTool(registration)
  t.after(dispose)
  const original = getDynamicTool(name, { userId })
  const found = await runProposal({
    name: 'search_tools', args: { query: 'select:write_file' },
    fallbackToolSpecs: [search, original.spec],
    executeTool: async () => ({ ok: true }),
  })
  const checkpoint = found.checkpoints.find(state => state.completionGuards.dynamicallyMountedToolNames.includes(name))
  assert.equal(checkpoint.completionGuards.mountedToolRegistrationIds[name], original.registrationId)
  const resume = async spec => {
    const run = await runProposal({
      restored: { state: JSON.parse(JSON.stringify(checkpoint)) }, fallbackToolSpecs: [search, spec],
    })
    return run.requests[0].includes(name)
  }
  assert.equal(await resume(original.spec), true)
  const replace = registerDynamicTool(registration)
  t.after(replace)
  assert.equal(await resume(getDynamicTool(name, { userId }).spec), false)
  assert.equal(await resume(original.spec), false)
  replace()
  assert.equal(await resume(original.spec), true)
  dispose()
  assert.equal(await resume(write), false)
})

test('pending calls still require approval and a committed writer is recovered without replay', async () => {
  const id = 'deferred-resume'
  const target = path.join(directory, 'resume.txt')
  const args = { path: target, content: 'first' }
  const restored = { toolCalls: [{
    id: 'pending', name: 'write_file', args, argumentsText: JSON.stringify(args), checkpointStatus: 'pending',
  }] }
  const first = await runProposal({ restored, id })
  assert.deepEqual(first.approvals, ['write_file'])
  assert.equal(fs.readFileSync(target, 'utf8'), 'first')
  const executing = first.checkpoints.find(state => state.toolCalls?.[0]?.checkpointStatus === 'executing')
  assert.deepEqual(executing.completionGuards.dynamicallyMountedToolNames, ['write_file'])

  fs.writeFileSync(target, 'later edit')
  const recovered = await runProposal({ id, restored: executing, toolsConfig: { disabled: ['write_file'] } })
  assert.deepEqual(recovered.approvals, [])
  assert.equal(recovered.outcomes[0]?.ok, true)
  assert.equal(fs.readFileSync(target, 'utf8'), 'later edit')
  assert.ok(recovered.requests.every(names => !names.includes('write_file')))
  assert.deepEqual(recovered.checkpoints.at(-1).completionGuards.dynamicallyMountedToolNames, [])
})

test('an executing deferred write with no ledger entry stays unknown', async () => {
  const target = path.join(directory, 'unknown.txt')
  const args = { path: target, content: 'must not run' }
  const restored = { toolCalls: [{
    id: 'unknown', name: 'write_file', args, argumentsText: JSON.stringify(args),
    checkpointStatus: 'executing', checkpointReadOnly: false, checkpointExecutionArgs: args,
  }] }
  await assert.rejects(runProposal({ restored }), { code: 'SIDE_EFFECT_OUTCOME_UNKNOWN', unsafeToReplay: true })
  assert.equal(fs.existsSync(target), false)
})

test('a deferred tool outside the current chat catalog cannot reach an injected dispatcher on resume', async () => {
  const args = { path: 'unavailable.txt', content: 'blocked' }
  const restored = {
    completionGuards: { dynamicallyMountedToolNames: ['write_file'] },
    toolCalls: [{ id: 'revoked', name: 'write_file', args, checkpointStatus: 'pending' }],
  }
  const dispatched = []
  const run = await runProposal({
    restored, fallbackToolSpecs: [search],
    executeTool: async ({ name }) => { dispatched.push(name); return { ok: true } },
  })
  assert.deepEqual(run.approvals, [])
  assert.deepEqual(dispatched, [])
  assert.equal(run.outcomes[0]?.code, 'unknown_tool')
})
