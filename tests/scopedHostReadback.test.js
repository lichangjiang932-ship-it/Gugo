import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createUser } from '../server/db.js'
import { resolveForFileTool } from '../server/services/fileToolPathPolicy.js'
import { dispatchFsShellTool } from '../server/adapters/fsShellTools.js'
import { bindExistingFileEditScope } from '../server/adapters/existingFileEditScope.js'
import { withExistingFileEditPolicy } from '../server/core/existingFileEditPolicy.js'
import { grantLocalPath, withTurnProjectDirectory } from '../server/services/localFileAccessService.js'
import { HOST_EDIT_HANDOFF_MARKER, HOST_PATCH_READBACK_MARKER, refreshRepairReadbackCue } from '../server/services/loop/hostPatchReadback.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const asTool = (name, value) => ({ role: 'tool', name, content: JSON.stringify(value) })
const tools = SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'edit_file'].includes(spec.name))
const names = ['dispatch.js', 'retry.js', 'unmodified.js']
const before = 'export const limit = 1\n'
const after = 'export const limit = 2\n'

function fixture(label) {
  const userId = `host-scoped-readback-${label}`
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'scoped-readback-'))
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  for (const name of names) fs.writeFileSync(path.join(root, name), name === 'unmodified.js' ? before : after)
  const binding = bindExistingFileEditScope(root, names)
  const absolute = name => path.join(binding.root, name)
  const read = name => asTool('read_file', { ok: true, absolutePath: absolute(name), sha256: digest(before), scope: 'grant' })
  const write = (name, more = {}) => asTool('edit_file', { ok: true, scope: 'grant', sha256: digest(after), changedAbsolutePaths: [absolute(name)], ...more })
  const user = { role: 'user', content: 'Repair the ordering and retry behavior across the project. The caller runs project tests.' }
  const beforeMessages = [user, read('dispatch.js'), read('retry.js'), write('dispatch.js'), write('retry.js')]
  const config = { allowed: ['read_file', 'edit_file'], editExistingPaths: names, hostVerificationHandoff: 'project_tests_by_host' }
  const phases = []
  const defaults = {
    context: { runtime: { services: { resolveForFileTool } } },
    toolDispatch: { dispatchFsShellTool },
    job: { origin: 'chat', userId }, loopPolicyMode: 'light', toolsConfig: config, verificationProjectDirectory: binding.root,
    requestedMutationContract: { requiresConcreteMutationEvidence: false }, mutationExecutionObserved: true,
    hasRequiredExecutionEvidence: () => true, hasRequiredArtifacts: () => true, needsDeliverableSelection: () => false,
    mutationContentBinding: { expectedDigest: target => names.slice(0, 2).some(name => absolute(name) === target) ? digest(after) : null },
    pendingMutationTargets: new Set(names.slice(0, 2)), pendingDeletionTargets: new Set(), onModelPhase: event => phases.push(event.phase),
  }
  const request = async ({ scoped = true, ...options } = {}) => {
    const state = { ...defaults, convo: [...beforeMessages], ...options }
    const run = () => withTurnProjectDirectory({ userId, projectDirectory: binding.root }, () => refreshRepairReadbackCue(state, tools))
    const answerOnly = scoped ? await withExistingFileEditPolicy(binding, run) : await run()
    return { answerOnly, cue: state.convo.findLast(message => message.role === 'system' && message.content.startsWith(HOST_PATCH_READBACK_MARKER))?.content }
  }
  return { absolute, binding, userId, phases, request, beforeMessages, write, read, user, config }
}

test('scoped multi-file read-back reuses exactly the committed bytes without forcing a final answer or promoting tests', async () => {
  const f = fixture('bounded')
  const { cue, answerOnly } = await f.request()
  assert.match(cue || '', /dispatch\.js/u)
  assert.match(cue, /retry\.js/u)
  assert.match(cue, /does not verify project tests/u)
  assert.match(cue, /Do not re-read solely/u)
  assert.doesNotMatch(cue, /unmodified\.js|export const limit/u)
  assert.ok(!cue.includes(digest(after)) && !cue.includes(f.absolute('dispatch.js')))
  assert.ok(!cue.includes(HOST_EDIT_HANDOFF_MARKER))
  assert.equal(Boolean(answerOnly), false)
  assert.deepEqual(f.phases, ['host_patch_readback'])
  const restored = await f.request({ restoredModelInvocation: { status: 'in_flight' }, convo: [...f.beforeMessages, { role: 'system', content: cue }] })
  assert.equal(Boolean(restored.answerOnly), false)
  assert.equal(restored.cue, cue)
  assert.deepEqual(f.phases, ['host_patch_readback'])
})

test('the real loop offers scoped read-back without settling completion or hiding file tools', async () => {
  const f = fixture('loop')
  for (const name of names) fs.writeFileSync(f.absolute(name), before)
  const observed = [], requests = []
  const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const edit = name => call(`edit-${name}`, 'edit_file', { path: name, old_string: 'limit = 1', new_string: 'limit = 2', expected_sha256: digest(before) })
  let response = 0
  const result = await withExistingFileEditPolicy(f.binding, () => withTurnProjectDirectory({
    userId: f.userId, projectDirectory: f.binding.root,
  }, () => runToolsLoop({
    job: { id: 'scoped-readback-loop', userId: f.userId, origin: 'chat', prompt: f.user.content, userPrompt: f.user.content },
    step: { id: 'fixture-step', kind: 'chat' }, messages: [f.user], intentMode: 'execute', loopPolicyMode: 'light',
    approvalMode: 'acceptEdits', toolSpecs: tools, toolsConfig: f.config, enableToolHooks: false, maxIters: 4,
    saveCheckpoint: async () => true,
    requestToolApproval: async ({ toolName, args }) => ({ proceed: ['read_file', 'edit_file'].includes(toolName) && names.slice(0, 2).includes(args.path), args, approvalId: 'approved-scope-fixture' }),
    onToolCompleted: (outcome) => { observed.push([outcome.call?.name, outcome.result?.ok, outcome.result?.code ?? null]) },
    runModel: request => {
      requests.push({ cue: request.messages.find(message => message.content?.startsWith?.(HOST_PATCH_READBACK_MARKER))?.content,
        tools: request.tools.map(spec => spec.function?.name), choice: request.toolChoice })
      if (++response === 1) return { toolCalls: names.slice(0, 2).map(name => call(`read-${name}`, 'read_file', { path: name })) }
      if (response === 2) return { toolCalls: [edit('dispatch.js')] }
      if (response === 3) return { toolCalls: [edit('retry.js')] }
      return { content: 'Updated dispatch and retry code. I did not run project tests.', toolCalls: [] }
    },
  })))
  assert.deepEqual(observed.slice(0, 4), [['read_file', true, null], ['read_file', true, null], ['edit_file', true, null], ['edit_file', true, null]])
  assert.equal(requests[2]?.cue, undefined, 'one un-named write is not a multi-file read-back')
  const grouped = requests[3]
  assert.match(grouped?.cue || '', /dispatch\.js.*retry\.js/u)
  assert.ok(grouped.tools.includes('read_file') && grouped.tools.includes('edit_file'))
  assert.notEqual(grouped.choice, 'none')
  assert.equal(result.incomplete, undefined)
  assert.equal(fs.readFileSync(f.absolute('dispatch.js'), 'utf8'), after)
  assert.equal(fs.readFileSync(f.absolute('retry.js'), 'utf8'), after)
  assert.equal(fs.readFileSync(f.absolute('unmodified.js'), 'utf8'), before)
})

test('scoped read-back leaves an explicit single-file answer-only handoff unchanged', async () => {
  const f = fixture('single-first')
  const result = await f.request({
    pendingMutationTargets: new Set(['dispatch.js']),
    requestedMutationContract: { requiresConcreteMutationEvidence: true, snapshot: () => ({ required: ['dispatch.js'] }) },
  })
  assert.equal(result.answerOnly, true)
  assert.ok(result.cue.includes(HOST_EDIT_HANDOFF_MARKER))
  assert.doesNotMatch(result.cue, /retry\.js/u)
  assert.deepEqual(f.phases, ['host_edit_handoff'])
})

test('a later successful read restores evidence after a named read failure', async () => {
  const f = fixture('replacement-read')
  const failed = asTool('read_file', { ok: false, _gugoResultMetadata: { path: f.absolute('retry.js') }, _truncated: true })
  const { cue } = await f.request({ convo: [f.user, f.read('dispatch.js'), f.read('retry.js'), failed,
    f.read('retry.js'), f.write('dispatch.js'), f.write('retry.js')] })
  assert.match(cue || '', /dispatch\.js.*retry\.js/u)
})

test('scoped read-back keeps default tools and rejects incomplete, stale or unrelated write evidence', async () => {
  const f = fixture('closed')
  for (const option of [
    { scoped: false },
    { toolDispatch: {} },
    { toolsConfig: { ...f.config, hostVerificationHandoff: undefined } },
    { appliedSteeringIds: new Set(['new-direction']) },
    { pendingDeletionTargets: new Set(['removed.js']) },
    { hasPendingTaskVerificationRepair: () => true },
    { convo: [...f.beforeMessages, f.user] },
    { convo: [f.user, f.read('dispatch.js'), f.read('retry.js'),
      asTool('read_file', { ok: false, path: 'retry.js' }), f.write('dispatch.js'), f.write('retry.js')] },
    { convo: [f.user, f.read('dispatch.js'), f.read('retry.js'),
      asTool('read_file', { ok: true, _truncated: true }), f.write('dispatch.js'), f.write('retry.js')] },
    { convo: [f.user, f.read('dispatch.js'), f.read('retry.js'),
      asTool('read_file', { ok: true, path: 'retry.js', scope: 'grant', largeFileSlice: true, returnedLines: 5 }),
      f.write('dispatch.js'), f.write('retry.js')] },
    { convo: [f.user, f.read('dispatch.js'), f.read('retry.js'),
      asTool('read_file', { ok: true, path: 'dispatch.js', scope: 'workspace', largeFileSlice: true }),
      f.read('dispatch.js'), f.write('dispatch.js'), f.write('retry.js')] },
    { convo: [...f.beforeMessages, asTool('read_file', { ok: false, absolutePath: f.absolute('retry.js') })] },
    { convo: [...f.beforeMessages, asTool('edit_file', { ok: false, _truncated: true })] },
    { convo: [...f.beforeMessages, f.write('retry.js', { sha256: undefined })] },
    { convo: [...f.beforeMessages, f.write('retry.js', { changedAbsolutePaths: [f.absolute('retry.js'), f.absolute('dispatch.js')] })] },
    { convo: [...f.beforeMessages, f.write('unmodified.js')] },
    { mutationContentBinding: { expectedDigest: () => null } },
  ]) {
    assert.deepEqual(await f.request(option), { answerOnly: undefined, cue: undefined })
  }
  fs.writeFileSync(f.absolute('retry.js'), before)
  assert.equal((await f.request()).cue, undefined)
  assert.deepEqual(f.phases, [])
})

const staleVersionFailure = { ok: false, code: 'FS_STALE_VERSION', status: 409, retryable: false, error: 'File version changed.', hint: 'Read the file again.' }
const malformedVersionFailure = { ok: false, code: 'FS_CHECKSUM_INVALID', status: 400, retryable: false, error: 'Invalid version checksum.' }

test('scoped multi-file read-back recovers after a version rejection using only later writes', async () => {
  const invalidRef = { ok: false, executed: false, retryable: true, code: 'FS_READ_REFERENCE_INVALID', error: 'Read again.' }
  for (const [label, receipt] of [['stale', staleVersionFailure], ['format', malformedVersionFailure], ['reference', invalidRef]]) {
    const f = fixture('recovered-' + label)
    const failure = asTool('edit_file', receipt)
    const history = [...f.beforeMessages, failure]
    assert.equal((await f.request({ convo: history })).cue, undefined)
    assert.equal((await f.request({ convo: [...history, f.read('retry.js'), f.write('retry.js')] })).cue, undefined)
    const recovered = await f.request({ convo: [...history, f.read('retry.js'), f.write('retry.js'), f.write('dispatch.js')] })
    assert.match(recovered.cue || '', /dispatch\.js.*retry\.js/u)
    assert.equal(recovered.answerOnly, false)
    assert.doesNotMatch(recovered.cue, /unmodified\.js|\[HOST EDIT HANDOFF\]/u)
  }
})

test('scoped read-back uses only the last committed digest after consecutive edits', async () => {
  const f = fixture('later-digest')
  const finalBytes = 'export const limit = 3\n'
  fs.writeFileSync(f.absolute('dispatch.js'), finalBytes)
  const edit = f.write('dispatch.js', { sha256: digest(finalBytes) })
  const convo = [...f.beforeMessages, edit]
  assert.equal((await f.request({ convo })).cue, undefined, 'the prior ledger digest cannot attest the new write')
  const mutationContentBinding = { expectedDigest: target => {
    if (target === f.absolute('dispatch.js')) return digest(finalBytes)
    return target === f.absolute('retry.js') ? digest(after) : null
  } }
  assert.match((await f.request({ convo, mutationContentBinding })).cue || '', /dispatch\.js.*retry\.js/u)
  fs.writeFileSync(f.absolute('dispatch.js'), after)
  assert.equal((await f.request({ convo, mutationContentBinding })).cue, undefined, 'the prior bytes cannot attest the new write')
})

test('the scoped loop recovers advice after a real stale edit and reads back the last committed version', async () => {
  const f = fixture('real-recovery')
  const [dispatch, retry, protectedName] = names
  for (const name of names) fs.writeFileSync(f.absolute(name), before)
  const requests = [], writes = [], errors = [], events = []
  const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const read = (id, name) => call(id, 'read_file', { path: name })
  const edit = (id, name, value, oldValue, lock) => call(id, 'edit_file', {
    path: name, old_string: 'limit = ' + oldValue, new_string: 'limit = ' + value, expected_sha256: lock,
  })
  const result = await withExistingFileEditPolicy(f.binding, () => withTurnProjectDirectory({
    userId: f.userId, projectDirectory: f.binding.root,
  }, () => runToolsLoop({
    job: { id: 'real-readback-recovery', userId: f.userId, origin: 'chat', prompt: f.user.content, userPrompt: f.user.content },
    step: { id: 'fixture-step', kind: 'chat' }, messages: [f.user], intentMode: 'execute', loopPolicyMode: 'light',
    approvalMode: 'acceptEdits', toolSpecs: tools, toolsConfig: f.config, enableToolHooks: false, maxIters: 7,
    saveCheckpoint: async () => true,
    requestToolApproval: async ({ toolName, args }) => ({ proceed: ['read_file', 'edit_file'].includes(toolName) && [dispatch, retry].includes(args.path), args, approvalId: 'approved-scope-fixture' }),
    onModelPhase: ({ phase }) => { if (phase === 'host_patch_readback') events.push(phase) },
    onToolCompleted: ({ call: action, result: receipt }) => {
      if (action?.name !== 'edit_file') return
      if (receipt.ok === true) {
        writes.push(receipt.sha256)
        events.push('write')
      } else {
        errors.push(receipt.code)
        events.push('rejected')
        assert.equal(receipt.status, 409)
        assert.equal(receipt.changedAbsolutePaths, undefined)
      }
    },
    runModel: request => {
      requests.push({ cue: request.messages.find(message => message.content?.startsWith?.(HOST_PATCH_READBACK_MARKER))?.content,
        tools: request.tools.map(spec => spec.function?.name), choice: request.toolChoice })
      switch (requests.length) {
      case 1: return { toolCalls: [read('read-dispatch', dispatch), read('read-retry', retry)] }
      case 2: return { toolCalls: [edit('wrong', dispatch, 2, 1, digest('definitely stale'))] }
      case 3: return { toolCalls: [read('fresh', dispatch)] }
      case 4: return { toolCalls: [edit('write-dispatch', dispatch, 2, 1, digest(before)), edit('write-retry', retry, 2, 1, digest(before))] }
      case 5: return { toolCalls: [edit('edit-again', dispatch, 3, 2, digest(after))] }
      default: return { content: 'Updated dispatch and retry code. I did not run project tests.', toolCalls: [] }
      }
    },
  })))
  assert.deepEqual(errors, ['FS_STALE_VERSION'])
  assert.equal(writes.length, 3)
  assert.deepEqual(events, ['rejected', 'write', 'write', 'host_patch_readback', 'write', 'host_patch_readback'])
  assert.equal(requests[2]?.cue, undefined)
  assert.match(requests[4]?.cue || '', /dispatch\.js.*retry\.js/u)
  const finalRequest = requests[5]
  assert.match(finalRequest?.cue || '', /dispatch\.js.*retry\.js/u)
  assert.ok(finalRequest.tools.includes('read_file') && finalRequest.tools.includes('edit_file'))
  assert.notEqual(finalRequest.choice, 'none')
  assert.equal(result.incomplete, undefined)
  assert.equal(fs.readFileSync(f.absolute(dispatch), 'utf8'), 'export const limit = 3\n')
  assert.equal(fs.readFileSync(f.absolute(retry), 'utf8'), after)
  assert.equal(fs.readFileSync(f.absolute(protectedName), 'utf8'), before)
})

test('unknown, contradictory or clipped edit failures cannot be recovered as version rejections', async () => {
  const f = fixture('unsettled-edit')
  for (const result of [
    { code: 'SIDE_EFFECT_OUTCOME_UNKNOWN' },
    { _truncated: true },
    { changedAbsolutePaths: [f.absolute('retry.js')] },
    { writtenAbsolutePaths: [f.absolute('retry.js')] },
    { executed: true },
    { cancelled: true },
    { requiresUserVerification: true },
    { unsafeToReplay: true },
    { approvalRequired: true },
    { status: 408 },
    { retryable: true },
    { error: null },
  ]) {
    const convo = [...f.beforeMessages, asTool('edit_file', { ...staleVersionFailure, ...result }),
      f.read('retry.js'), f.read('dispatch.js'), f.write('retry.js'), f.write('dispatch.js')]
    assert.equal((await f.request({ convo })).cue, undefined)
  }
})
