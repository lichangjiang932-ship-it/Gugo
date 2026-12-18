import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { createRequestedMutationContract, requestedFileMutations } from '../server/services/loop/requestedMutationContract.js'
import { recordMutationEvidence } from '../server/services/loop/runtime-recordMutationEvidence.js'
import { encodeSideEffectOutcome } from '../server/services/sideEffectExecutionSerialization.js'

const scope = { userId: 'owner', jobId: 'turn', sessionId: 'session', projectDirectory: path.resolve('project') }
const prompt = 'Update both src/a.js and src/b.js and verify each change.'
const contract = (restored = null) => createRequestedMutationContract({
  text: prompt, scope, enabled: true, restored,
})

test('required writes distinguish output names from input, inspection, quoted code and prohibitions', () => {
  assert.deepEqual(requestedFileMutations(prompt), ['src/a.js', 'src/b.js'])
  assert.deepEqual(requestedFileMutations('Update src/a.js and src/b.js using examples/input.js; read README.md.'),
    ['src/a.js', 'src/b.js'])
  assert.deepEqual(requestedFileMutations('Do not update src/a.js and src/b.js.'), [])
  assert.deepEqual(requestedFileMutations('Explain this example:\n```\nUpdate src/a.js and src/b.js\n```'), [])
  assert.deepEqual(requestedFileMutations('请修改 src/a.js 和 src/b.js，然后检查 README.md。'),
    ['src/a.js', 'src/b.js'])
  assert.deepEqual(requestedFileMutations('请把 src/a.js 和 src/b.js 都修复好。'), ['src/a.js', 'src/b.js'])
  assert.deepEqual(requestedFileMutations('修改 a.js 并更新 b.js。'), ['a.js', 'b.js'])
  assert.deepEqual(requestedFileMutations('修改a.js并更新b.js，同时修复c.js。'), ['a.js', 'b.js', 'c.js'])
  assert.deepEqual(requestedFileMutations('Edit a.js, b.js, and c.js.'), ['a.js', 'b.js', 'c.js'])
  assert.deepEqual(requestedFileMutations('Edit a.js and update b.js, then read c.js.'), ['a.js', 'b.js'])
  assert.deepEqual(requestedFileMutations('Explain how to edit a.js and update b.js.'), [])
  assert.deepEqual(requestedFileMutations('Do not edit a.js and update b.js.'), [])
  assert.deepEqual(requestedFileMutations('修改 a.js，禁止修改 b.js、c.js。'), ['a.js'])
  assert.deepEqual(requestedFileMutations('修改 a.js，内容为“修改 b.js 并更新 c.js”。'), ['a.js'])
})

test('approval edits persist a new pending path without merging outputs or authorizing protected files', () => {
  const options = { text: 'Edit a.js and update b.js. Do not edit c.js.', scope, enabled: true }
  const value = createRequestedMutationContract(options)
  value.retargetApprovedWrite('a.js', 'b.js')
  value.retargetApprovedWrite('a.js', 'c.js')
  assert.deepEqual(value.missing(), ['a.js', 'b.js'])
  value.retargetApprovedWrite('a.js', 'other.js')
  const resumed = createRequestedMutationContract({ ...options, restored: value.snapshot() })
  resumed.record(['a.js', 'b.js'])
  assert.deepEqual(resumed.missing(), ['other.js'])
  resumed.record(['other.js'])
  assert.equal(resumed.satisfied(), true)
})

test('every explicit required output needs matching evidence in the selected project', () => {
  const value = contract()
  assert.equal(value.satisfied(), false)
  value.record([path.resolve('other-project', 'src/a.js')])
  assert.deepEqual(value.missing(), ['src/a.js', 'src/b.js'])
  value.record([path.join(scope.projectDirectory, 'src/a.js')])
  assert.deepEqual(value.missing(), ['src/b.js'])
  value.record(['src/b.js'])
  assert.equal(value.satisfied(), true)
})

const exactRepair = 'Repair src/a.js. Edit only src/a.js; leave all other files unchanged.'
const exactOptions = { text: exactRepair, enabled: true, scope }

test('only a fresh, directly named and explicitly exclusive repair opts into strict evidence', () => {
  const value = createRequestedMutationContract(exactOptions)
  assert.equal(value.requiresConcreteMutationEvidence, true)
  assert.deepEqual(value.missing(), ['src/a.js'])
  for (const text of [
    'Repair `src/a.js`. Edit only `src/a.js`.',
    "Repair src/a.js. It's broken. Edit only src/a.js. Don't touch any other files.",
    'Repair `src/Part. One.js`. Edit only `src/Part. One.js`.',
  ]) assert.equal(createRequestedMutationContract({ ...exactOptions, text }).requiresConcreteMutationEvidence, true, text)
  const absolute = path.join(scope.projectDirectory, 'src/a.js')
  const aliased = createRequestedMutationContract({ ...exactOptions, text: `Repair src/a.js. Edit only "${absolute}".` })
  assert.equal(aliased.requiresConcreteMutationEvidence, true)
  assert.deepEqual(aliased.missing(), ['src/a.js'])
  const retargeted = createRequestedMutationContract(exactOptions)
  retargeted.steer('Do not edit src/a.js. Edit only src/b.js.')
  assert.deepEqual(retargeted.missing(), ['src/b.js'])
  const direct = createRequestedMutationContract({ ...exactOptions, text: 'Repair src/a.js.' })
  assert.equal(direct.requiresConcreteMutationEvidence, false)
  assert.deepEqual(direct.missing(), ['src/a.js'])
  assert.equal(createRequestedMutationContract({ ...exactOptions, text: 'Repair src/a.js. Explain "Edit only src/a.js."' }).requiresConcreteMutationEvidence, false)
  const narrowed = createRequestedMutationContract({ ...exactOptions, text: 'Repair src/a.js with config. Edit only src/b.js.' })
  assert.deepEqual(narrowed.missing(), ['src/b.js'])
  assert.equal(createRequestedMutationContract({ ...exactOptions, enabled: false }).satisfied(), true)
  const existing = { ...value.snapshot(), required: [], observed: [] }
  const restored = createRequestedMutationContract({ ...exactOptions, restored: existing })
  assert.deepEqual(restored.snapshot(), existing, 'an old checkpoint or user cancellation may have no pending targets')
  value.steer('Do not edit src/a.js.')
  assert.equal(value.satisfied(), true, 'live user steering still supersedes the earlier requirement')
})

test('exclusive repair requires real executor changes, not arguments, patch deletion or shell mtime', () => {
  const target = 'src/a.js'
  const absolute = path.join(scope.projectDirectory, target)
  const unrelated = path.join(scope.projectDirectory, 'src/b.js')
  const cases = [
    ['write_file', { path: target, changed: false, changedAbsolutePaths: [] }, false],
    ['edit_file', { path: target, changedAbsolutePaths: [unrelated] }, false],
    ['edit_file', { path: target, changedAbsolutePaths: [target] }, false],
    ['edit_file', { path: target, executed: false, changedAbsolutePaths: [absolute] }, false],
    ['patch_file', { path: target, dryRun: true, changedAbsolutePaths: [absolute] }, false],
    ['apply_patch', { changedAbsolutePaths: [absolute], writtenAbsolutePaths: [], changes: [{ op: 'delete', path: target }] }, false],
    ['apply_patch', { changedAbsolutePaths: [absolute, unrelated], writtenAbsolutePaths: [unrelated] }, false],
    ['apply_patch', { changedAbsolutePaths: [absolute], changes: [{ op: 'update', path: target }] }, false],
    ['apply_patch', { changedAbsolutePaths: [absolute], writtenAbsolutePaths: [absolute], changes: [{ op: 'update', path: `nested/${target}` }] }, true],
    ['bash_exec', { verifiedOutputs: [{ type: 'file', status: 'modified', absolutePath: absolute, mtimeChanged: true }] }, false],
    ['bash_exec', { verifiedOutputs: [{ type: 'file', status: 'modified', absolutePath: absolute, contentChanged: true }] }, true],
  ]
  for (const [name, result, satisfied] of cases) {
    const requestedMutationContract = createRequestedMutationContract(exactOptions)
    const state = { requestedMutationContract, executionScope: scope, mutatingProbeScripts: new Set() }
    const call = { name, args: name === 'bash_exec' ? { command: 'fixture-only', expected_outputs: [target] } : { path: target } }
    recordMutationEvidence(state, { result: { ok: true, ...result } }, call, true, {})
    assert.equal(requestedMutationContract.satisfied(), satisfied, JSON.stringify({ name, result }))
  }
})

test('compacting a large committed result preserves host write evidence, not the presentation', () => {
  const target = path.join(scope.projectDirectory, 'src/a.js')
  const encoded = encodeSideEffectOutcome({ ok: true, dry_run: false, writtenAbsolutePaths: [target],
    changedAbsolutePaths: [target], stdout: 'x'.repeat(140 * 1024) })
  const replay = JSON.parse(encoded)
  assert.equal(replay.ledgerOutcomeTruncated, true)
  assert.equal(replay.stdout, undefined)
  assert.deepEqual(replay.writtenAbsolutePaths, [target])
  assert.deepEqual(replay.changedAbsolutePaths, [target])
  const requestedMutationContract = createRequestedMutationContract(exactOptions)
  const state = { requestedMutationContract, executionScope: scope, mutatingProbeScripts: new Set() }
  recordMutationEvidence(state, { result: replay }, { name: 'apply_patch', args: {} }, true, {})
  assert.equal(requestedMutationContract.satisfied(), true)
})

test('a cold checkpoint restores observed writes without erasing remaining requirements or crossing owners', () => {
  const value = contract()
  value.record(['src/a.js'])
  const snapshot = JSON.parse(JSON.stringify(value.snapshot()))
  const restored = contract(snapshot)
  assert.deepEqual(restored.missing(), ['src/b.js'])
  const foreign = createRequestedMutationContract({
    text: prompt, scope: { ...scope, userId: 'another-owner' }, enabled: true, restored: snapshot,
  })
  assert.deepEqual(foreign.missing(), ['src/a.js', 'src/b.js'])
  const anotherProject = createRequestedMutationContract({
    text: prompt, scope: { ...scope, projectDirectory: path.resolve('another-project') },
    enabled: true, restored: snapshot,
  })
  assert.deepEqual(anotherProject.missing(), ['src/a.js', 'src/b.js'])
  assert.throws(() => contract({ ...snapshot, version: 2 }), {
    code: 'REQUESTED_MUTATION_CONTRACT_INVALID',
  })
})

test('new user steering may add, cancel or replace requirements and invalidates stale evidence', () => {
  const value = contract()
  value.record(['src/a.js'])
  value.steer('Also update src/c.js.')
  assert.deepEqual(value.missing(), ['src/b.js', 'src/c.js'])
  value.steer('Do not update src/b.js.')
  assert.deepEqual(value.missing(), ['src/c.js'])
  value.steer('Update only src/a.js instead.')
  assert.deepEqual(value.missing(), ['src/a.js'])
  value.record(['src/a.js'])
  assert.equal(value.satisfied(), true)
  assert.deepEqual(contract(value.snapshot()).missing(), [])
})


test('file targets distinguish list tokens, protected paths and literal file contents', () => {
  for (const text of [
    '修复 src/a.js 和 src/b.js，别改 src/c.js。',
    '修复src/a.js和src/b.js，不动src/c.js。',
    'Edit src/a.js and src/b.js, do not touch src/c.js.',
    'Edit src/a.js, src/b.js; leave src/c.js unchanged.',
  ]) {
    const value = createRequestedMutationContract({ text, scope, enabled: true })
    assert.deepEqual(value.missing(), ['src/a.js', 'src/b.js'], text)
    assert.deepEqual(value.snapshot().protectedPaths, ['src/c.js'], text)
  }
  assert.deepEqual(requestedFileMutations('更新 README.md，内容写为“安装 Node.js”。'), ['README.md'])
  assert.deepEqual(requestedFileMutations('Edit src/but-not.js and docs/then.txt.'), ['src/but-not.js', 'docs/then.txt'])
  assert.deepEqual(requestedFileMutations('Update "docs/A. One.md" and docs/B.md. Do not touch docs/C.md.'),
    ['docs/A. One.md', 'docs/B.md'])
  assert.deepEqual(requestedFileMutations('Edit README.md. Put the text “Update foo.js.” in it.'), ['README.md'])
  assert.deepEqual(requestedFileMutations('> Update source.js.\nUse this example in the answer:'), [])
})

test('protected files survive retry and block effective file and unproven local write proposals', () => {
  const text = '修改 src/a.js，保留 src/c.js 不变。'
  const first = createRequestedMutationContract({ text, scope, enabled: true })
  first.record(['src/a.js'])
  const resumed = createRequestedMutationContract({ text, scope, enabled: true, restored: first.snapshot() })
  assert.deepEqual(resumed.missing(), [])
  assert.equal(resumed.validate('edit_file', { path: 'src/a.js' }), null)
  assert.equal(resumed.validate('read_file', { path: 'src/c.js' }), null)
  for (const [name, args] of [
    ['write_file', { path: 'src/c.js' }],
    ['patch_file', { path: 'src/../src/c.js' }],
    ['apply_patch', { patch: '*** Begin Patch\n*** Update File: src/a.js\n*** Move to: src/c.js\n*** End Patch' }],
    ['bash_exec', { command: 'node local-script.js', expected_outputs: ['src/a.js'] }],
  ]) {
    const result = resumed.validate(name, args)
    assert.equal(result?.code, 'requested_file_scope_violation', name)
    assert.equal(result.executed, false, name)
  }
  assert.equal(resumed.validate('bash_exec', { command: 'npm test' }), null)
  resumed.steer('Also edit src/c.js.')
  assert.deepEqual(resumed.missing(), ['src/c.js'])
  assert.equal(resumed.validate('edit_file', { path: 'src/c.js' }), null)
})

test('a literal single-file order needs the matching target; only narrows writes too', () => {
  for (const text of ['修改 apps/backend/index.js。', 'Update apps/backend/index.js.']) {
    const value = createRequestedMutationContract({ text, scope, enabled: true })
    value.record(['apps/frontend/index.js'])
    assert.deepEqual(value.missing(), ['apps/backend/index.js'])
    value.record([path.join(scope.projectDirectory, 'apps/backend/index.js')])
    assert.equal(value.satisfied(), true)
  }
  const only = createRequestedMutationContract({ text: '仅修改 src/a.js；参考 src/b.js。', scope, enabled: true })
  assert.equal(only.requiresConcreteMutationEvidence, true)
  assert.equal(only.validate('edit_file', { path: 'src/a.js' }), null)
  assert.equal(only.validate('write_file', { path: 'src/b.js' })?.code, 'requested_file_scope_violation')
})

test('inspection-only qualifiers do not cancel unfinished writes and large target lists are not silently truncated', () => {
  const value = contract()
  value.steer('Also update src/c.js and only read README.md for verification.')
  assert.deepEqual(value.missing(), ['src/a.js', 'src/b.js', 'src/c.js'])
  value.steer('Only update src/c.js.')
  assert.deepEqual(value.missing(), ['src/c.js'])
  value.steer('Update src/d.js instead of src/c.js.')
  assert.deepEqual(value.missing(), ['src/d.js'])
  assert.equal(requestedFileMutations('Update ' + Array.from({ length: 80 }, (_, index) => `src/f${index}.js`).join(' and ')).length, 80)
  assert.throws(() => requestedFileMutations('Update ' + Array.from({ length: 513 }, (_, index) => `f${index}.js`).join(' and ')), {
    code: 'REQUESTED_MUTATION_CONTRACT_LIMIT',
  })
})
