import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeInlineArtifactReferences } from '../src/lib/sessionArtifactReferences.js'
import { createTrustedSessionFileIndex } from '../src/lib/trustedSessionFileIndex.js'
import { sessionOutcomes } from '../src/pages/ChatSplit/outcomes/sessionOutcomes.js'

const scope = { ownerScope: 'local:alice', sessionId: 'session-a', workspacePath: 'D:/project' }
const source = 'D:/project/out.txt'
const target = 'D:/project/done.txt'
const digest = 'a'.repeat(64)
const otherDigest = 'b'.repeat(64)

const file = (path, id = 'old') => ({ path, id, filename: path.split('/').at(-1) })
const assistant = (id, toolCalls, meta = {}) => ({
  id, role: 'assistant', meta: { serverTurnId: id, toolCalls, ...meta },
})
const tool = (name, result, { id = name, status = 'done', args = {} } = {}) => ({
  id, name, status, arguments: JSON.stringify(args), result: JSON.stringify(result),
})
const testPassed = (cwd = scope.workspacePath, id = 'check') => tool('run_project_check', {
  ok: true, executed: true, check: 'test', verificationVerdict: 'passed',
  passed: true, exitCode: 0, executionCwd: cwd,
}, { id })
const rename = (from = source, to = target, { directory = false, ...fields } = {}) => ({
  from: from.split('/').at(-1), to: to.split('/').at(-1),
  fromAbsolutePath: from, toAbsolutePath: to, unchanged: false,
  type: directory ? 'directory' : 'file', recursive: directory, ...fields,
})
const moved = (entry = rename(), result = {}, options = {}) => tool('batch_rename', {
  ok: true, changedPaths: [entry.to], renamed: [entry], ...result,
}, options)
const downloaded = (result = {}, options = {}) => tool('file_download', {
  ok: true, path: 'out.txt', absolutePath: source, scope: 'workspace',
  bytes: 8, sha256: digest, changedPaths: ['out.txt'], ...result,
}, { args: { path: 'out.txt', overwrite: true }, ...options })
const initial = (calls = [testPassed()], files = [file(source)]) => assistant('before', calls, {
  verifiedLocalFiles: files,
})
const results = messages => sessionOutcomes({ ...scope, messages })
const lookup = messages => createTrustedSessionFileIndex({ ...scope, messages })
const checks = data => data.checks.map(check => check.status)

test('successful rename invalidates both old source and destination receipts without granting a new link', () => {
  const before = initial(undefined, [file(source, 'source'), file(target, 'destination')])
  const mutation = assistant('move', [moved()])
  const messages = [before, mutation]
  const outcomes = results(messages)
  assert.deepEqual(outcomes.outputs, [])
  assert.deepEqual(outcomes.changes.map(row => [row.name, row.status, row.detail]), [
    ['out.txt', 'move', ''], ['done.txt', 'move', ''],
  ])
  assert.deepEqual(checks(outcomes), ['changedAfter'])

  const index = lookup(messages)
  assert.equal(index.referencesForMessage(1, scope).length, 2, 'historical state remains available')
  assert.equal(index.resolveReference(source, scope).reference, null)
  assert.equal(index.resolveReference(target, scope).reference, null)
  assert.deepEqual(mergeInlineArtifactReferences({
    priorReferences: index.referencesForMessage(1, scope), currentMessage: mutation,
  }), [])

  const later = assistant('latest', [], { verifiedLocalFiles: [file(target, 'reverified')] })
  const replay = assistant('replay', [moved()], { serverTurnId: 'move' })
  const after = [...messages, later, replay]
  assert.equal(lookup(after).resolveReference(target, scope).reference?.url,
    '/api/local-files/verified/reverified?turnId=latest')
  assert.deepEqual(results(after).outputs.map(row => [row.name, row.status]), [['done.txt', 'verified']])
})

test('recursive directory moves affect both trees, not lookalike prefixes or POSIX case variants', () => {
  const oldTree = '/work/docs'
  const newTree = '/work/archive'
  const files = [
    file(oldTree + '/readme.md', 'old-source'), file(newTree + '/gone.txt', 'old-destination'),
    file(newTree + '-sibling/keep.txt', 'sibling'), file('/work/Docs/case.txt', 'case'),
  ]
  const move = assistant('move-dir', [moved(rename(oldTree, newTree, { directory: true }))])
  const messages = [initial([testPassed(oldTree + '/package')], files), move]
  const index = lookup(messages)
  assert.deepEqual(index.liveReferences.map(reference => reference.path), [
    '/work/archive-sibling/keep.txt', '/work/Docs/case.txt',
  ])
  assert.deepEqual(results(messages).outputs.map(row => row.name).sort(), ['case.txt', 'keep.txt'])
  assert.deepEqual(checks(results(messages)), ['changedAfter'], 'moving a checked project directory makes its check stale')
})

test('download overwrite invalidates older verification, does not stale an unrelated project and preserves a rerun', () => {
  const before = initial([testPassed(), testPassed('D:/project-sibling', 'other')])
  // A new mutation and a fresh check in the same message have distinct call order.
  const mutation = assistant('download', [downloaded(), testPassed(scope.workspacePath, 'rerun')])
  const outcomes = results([before, mutation])
  assert.deepEqual(outcomes.outputs, [])
  assert.deepEqual(outcomes.changes.map(row => [row.name, row.status, row.detail]), [['out.txt', 'modified', '']])
  assert.deepEqual(checks(outcomes), ['passed', 'passed', 'changedAfter'])
  assert.equal(lookup([before, mutation]).resolveReference(source, scope).reference, null)
  assert.deepEqual(checks(results([initial(), assistant('edit', [tool('edit_file', { ok: true, path: source })])])),
    ['changedAfter'], 'existing edit behavior remains')
})

test('non-applied, incomplete, foreign and unrelated tool receipts never evict evidence or stale checks', () => {
  const unchanged = rename(source, source, { unchanged: true })
  const rejected = [
    moved(unchanged),
    moved(rename(), { ok: false }),
    moved(rename(), { renamed: [], changedPaths: ['done.txt'] }),
    moved(rename(), {}, { args: { dry_run: true } }),
    moved(rename(), {}, { status: 'skipped' }),
    moved(rename(), { changedPaths: ['unpaired.txt'] }),
    downloaded({ executed: false }),
    downloaded({ sha256: 'not-a-digest' }),
    downloaded({ changedPaths: ['wrong.txt'] }),
    downloaded({ skipped: true }),
    downloaded({ unchanged: true }),
    downloaded({ systemFailure: true }),
    tool('edit_file', { ok: true, path: source, changedAbsolutePaths: [] }),
    downloaded({}, { status: 'cancelled' }),
    tool('read_file', { ok: true, path: 'out.txt', absolutePath: source, changedPaths: ['out.txt'], sha256: digest, bytes: 8 }),
  ]
  for (const [i, call] of rejected.entries()) {
    const messages = [initial(), assistant('rejected-' + i, [call])]
    assert.deepEqual(results(messages).changes, [], 'case ' + i)
    assert.deepEqual(checks(results(messages)), ['passed'], 'case ' + i)
    assert.equal(results(messages).outputs[0]?.status, 'verified', 'case ' + i)
    assert.equal(lookup(messages).resolveReference(source, scope).reference?.path, source, 'case ' + i)
  }
  for (const foreign of [
    assistant('foreign', [downloaded()], { ownerScope: 'local:bob' }),
    { ...assistant('user', [downloaded()]), role: 'user' },
  ]) {
    const messages = [initial(), foreign]
    assert.equal(results(messages).outputs[0]?.status, 'verified')
    assert.equal(lookup(messages).resolveReference(source, scope).reference?.path, source)
    assert.deepEqual(checks(results(messages)), ['passed'])
  }
})

test('same-turn durable receipts require a post-download readback of the new digest', () => {
  const verified = { verifiedLocalFiles: [file(source, 'durable')] }
  const read = (sha256, id = 'read') => tool('read_file', {
    ok: true, path: 'out.txt', absolutePath: source, sha256, content: 'example',
  }, { id })
  for (const calls of [[read(digest), downloaded()], [downloaded(), read(otherDigest)], [downloaded()]]) {
    const message = assistant('same-turn', calls, verified)
    assert.deepEqual(results([message]).outputs, [])
    assert.deepEqual(lookup([message]).liveReferences, [])
  }
  const fresh = assistant('same-turn', [downloaded(), read(digest)], verified)
  assert.equal(results([fresh]).outputs[0]?.status, 'verified')
  assert.equal(lookup([fresh]).resolveReference(source, scope).reference?.url,
    '/api/local-files/verified/durable?turnId=same-turn')
  const recreated = assistant('same-turn', [
    downloaded(), tool('edit_file', { ok: true, path: 'out.txt', changedAbsolutePaths: [source], sha256: otherDigest }),
    read(otherDigest),
  ], verified)
  assert.equal(results([recreated]).outputs[0]?.status, 'verified', 'a subsequent edit can verify a different final digest')
})

test('historical absolute receipts work but relative-only receipts do not retarget other project artifacts', () => {
  const legacy = assistant('legacy-absolute', [downloaded({
    path: source, absolutePath: undefined, changedPaths: [source],
  })])
  assert.deepEqual(results([initial(), legacy]).outputs, [])

  const old = assistant('legacy-relative', [downloaded({ absolutePath: undefined })])
  const outcomes = results([initial(), old])
  assert.equal(outcomes.changes[0]?.name, 'out.txt')
  assert.equal(outcomes.outputs[0]?.status, 'verified')
  assert.equal(lookup([initial(), old]).resolveReference(source, scope).reference?.path, source)
})
