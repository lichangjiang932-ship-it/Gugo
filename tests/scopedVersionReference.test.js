import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createUser } from '../server/db.js'
import { bindExistingFileEditScope } from '../server/adapters/existingFileEditScope.js'
import { withExistingFileEditPolicy } from '../server/core/existingFileEditPolicy.js'
import { grantLocalPath, withTurnProjectDirectory } from '../server/services/localFileAccessService.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { beginScopedVersionRead, clearScopedReadReferences, exposeScopedReadReference, invalidateScopedReadTarget, resolveScopedReadReference } from '../server/services/loop/steering.js'
import { upsertHook } from '../server/services/hooksService.js'

const before = 'export const limit = 1\n'
const after = 'export const limit = 2\n'
const intervening = 'export const limit = 1\n// updated after the read\n'
const names = ['dispatch.js', 'retry.js']
const nonce = /^read:[A-Za-z0-9_-]{22}$/u
const toolSpecs = SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'edit_file'].includes(spec.name))
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const sha256 = value => createHash('sha256').update(value).digest('hex')

async function runFixture(label, { rewrite, changeDuringApproval, useHash, newerRead, needsCaseInsensitivePath, blockResolvedSha, missingSibling } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'scoped-read-version-'))
  const userId = `version-reference-fixture-${label}`
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  if (blockResolvedSha) upsertHook({
    userId, event: 'pre_tool_use', toolPattern: 'edit_file', argumentMatcher: { expected_sha256: sha256(before) },
    kind: 'http', url: 'https://unused-fixture.invalid/', enabled: true, blocking: true,
  })
  const disk = name => path.join(root, name)
  for (const name of names) fs.writeFileSync(disk(name), before)
  if (needsCaseInsensitivePath && !fs.existsSync(disk(newerRead))) return null
  const binding = bindExistingFileEditScope(root, names)
  const prompt = 'Fix the dispatch limit while preserving other behavior.'
  let requests = 0, token = null
  const results = [], approved = []
  await withExistingFileEditPolicy(binding, () => withTurnProjectDirectory({ userId, projectDirectory: binding.root }, () => runToolsLoop({
    job: { id: `scoped-version-${label}`, userId, origin: 'chat', prompt, userPrompt: prompt },
    step: { id: 'fixture-step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    approvalMode: 'normal', toolSpecs, maxIters: 4, enableToolHooks: false, saveCheckpoint: async () => true,
    toolsConfig: { allowed: ['read_file', 'edit_file'], editExistingPaths: names },
    requestToolApproval: async ({ toolName, args }) => {
      if (toolName === 'edit_file') {
        approved.push(args.expected_sha256)
        if (changeDuringApproval) fs.writeFileSync(disk('dispatch.js'), intervening)
        if (rewrite === 'drop') {
          const edited = { ...args }
          delete edited.expected_sha256
          return { proceed: true, edited: true, args: edited, approvalId: 'fixture-drop-lock' }
        }
        if (rewrite) return { proceed: true, edited: true, args: { ...args, path: 'retry.js' }, approvalId: 'fixture-rewrite' }
      }
      return { proceed: true, args, approvalId: 'fixture-approved' }
    },
    onToolCompleted: (event) => results.push({ name: event.call.name, ok: event.result?.ok, code: event.result?.code }),
    runModel: request => {
      requests += 1
      if (requests === 1) {
        const paths = missingSibling ? [...names, 'absent.js'] : names
        return { toolCalls: paths.map(name => call(`read-${name}`, 'read_file', { path: name })) }
      }
      if (requests === 2) {
        const read = request.messages.find(message => message.role === 'tool' && message.tool_call_id === 'read-dispatch.js')
        token = JSON.parse(read?.content || '{}').version_ref
        if (!useHash) assert.match(token || '', nonce, 'the authorized read exposes a version reference')
        if (newerRead) return { toolCalls: [call('newer-read', 'read_file', { path: typeof newerRead === 'string' ? newerRead : 'dispatch.js' })] }
      }
      if (requests === (newerRead ? 3 : 2)) return { toolCalls: [call('edit-target', 'edit_file', { path: 'dispatch.js',
        old_string: 'limit = 1', new_string: 'limit = 2', expected_sha256: useHash ? sha256(before) : token })] }
      return { content: 'Project tests were not run.', toolCalls: [] }
    },
  })))
  return { token, approved, results, dispatch: fs.readFileSync(disk('dispatch.js'), 'utf8'), retry: fs.readFileSync(disk('retry.js'), 'utf8') }
}

test('scoped read reference reaches approval and still uses the full digest at the authorized write', async () => {
  const result = await runFixture('bound')
  assert.deepEqual(result.approved, [result.token])
  assert.deepEqual(result.results.find(result => result.name === 'edit_file'), { name: 'edit_file', ok: true, code: undefined })
  assert.equal(result.dispatch, after)
  assert.equal(result.retry, before)
})

test('a failed sibling read in the same batch preserves the successful file reference', async () => {
  const result = await runFixture('mixed-batch', { missingSibling: true })
  assert.ok(result.results.some(item => item.name === 'read_file' && item.ok === false))
  assert.equal(result.dispatch, after)
  assert.equal(result.retry, before)
})

test('scoped read reference does not carry over to an approval-edited path', async () => {
  const result = await runFixture('wrong-path', { rewrite: true })
  assert.equal(result.results.find(result => result.name === 'edit_file')?.code, 'FS_READ_REFERENCE_INVALID')
  assert.equal(result.dispatch, before)
  assert.equal(result.retry, before)
})

test('approval cannot silently turn a version-locked edit into an unlocked edit', async () => {
  const result = await runFixture('removed-reference', { rewrite: 'drop' })
  assert.equal(result.results.find(result => result.name === 'edit_file')?.code, 'FS_READ_REFERENCE_INVALID')
  assert.equal(result.dispatch, before)
})

test('scope still refuses stale actual bytes, even though the resolved read reference is valid', async () => {
  const result = await runFixture('stale-file', { changeDuringApproval: true })
  assert.equal(result.results.find(result => result.name === 'edit_file')?.code, 'FS_STALE_VERSION')
  assert.equal(result.dispatch, intervening)
  assert.equal(result.retry, before)
})

test('a newer read supersedes its earlier reference even on unchanged bytes', async () => {
  const result = await runFixture('newer-read', { newerRead: true })
  assert.equal(result.results.find(result => result.name === 'edit_file')?.code, 'FS_READ_REFERENCE_INVALID')
  assert.equal(result.dispatch, before)
})

test('a later legitimate relative read path spelling supersedes the same physical file version', async () => {
  const result = await runFixture('newer-relative-read', { newerRead: './dispatch.js' })
  assert.deepEqual(result.results.slice(0, 3).map(row => [row.name, row.ok]), Array(3).fill(['read_file', true]))
  assert.equal(result.results.find(row => row.name === 'edit_file')?.code, 'FS_READ_REFERENCE_INVALID')
  assert.equal(result.dispatch, before)
})

test('Windows reading the same file with different casing supersedes its older reference', { skip: process.platform !== 'win32' }, async t => {
  const result = await runFixture('newer-case-read', { newerRead: 'DISPATCH.js', needsCaseInsensitivePath: true })
  if (!result) return t.skip('fixture directory is case sensitive')
  assert.deepEqual(result.results.slice(0, 3).map(row => [row.name, row.ok]), Array(3).fill(['read_file', true]))
  assert.equal(result.results.find(row => row.name === 'edit_file')?.code, 'FS_READ_REFERENCE_INVALID')
  assert.equal(result.dispatch, before)
})

test('scoped dispatch applies the blocking Hook matcher to the full resolved digest', async () => {
  const result = await runFixture('block-full-sha', { blockResolvedSha: true })
  assert.deepEqual(result.approved, [result.token])
  assert.equal(result.results.find(result => result.name === 'edit_file')?.code, 'hook_unavailable_in_existing_edit_scope')
  assert.equal(result.dispatch, before)
})

test('host-issued references are execution-local and a later read or write invalidates them', () => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'version-reference-turn-boundary-'))
  for (const name of names) fs.writeFileSync(path.join(root, name), before)
  const [targetPath, other] = names
  const binding = bindExistingFileEditScope(root, names)
  const raw = { ok: true, scope: 'workspace', absolutePath: binding.lookup(targetPath).full, sha256: sha256(before), content: before }
  assert.deepEqual(exposeScopedReadReference(raw, beginScopedVersionRead(targetPath)), raw)
  const prior = withExistingFileEditPolicy(binding, () => {
    const ticket = beginScopedVersionRead(targetPath)
    assert.deepEqual(exposeScopedReadReference(raw, { ...ticket }), raw, 'a copied ticket has no authority')
    const forged = 'read:' + 'A'.repeat(22)
    ticket.execution.readVersionsFor(Symbol('scopedReadIssuer')).set(raw.absolutePath, { reference: forged, sha256: raw.sha256 })
    assert.equal(resolveScopedReadReference({ targetPath, reference: forged }), null)
    const issued = exposeScopedReadReference(raw, ticket)
    const request = { targetPath, reference: issued.version_ref }
    assert.deepEqual(Object.keys(ticket.execution), ['binding'])
    assert.equal(JSON.stringify(ticket.execution).includes(issued.version_ref), false)
    assert.deepEqual(exposeScopedReadReference(raw, ticket), raw, 'a consumed ticket cannot issue twice')
    withExistingFileEditPolicy(binding, () => {
      assert.equal(resolveScopedReadReference(request), null)
      clearScopedReadReferences()
    })
    assert.equal(resolveScopedReadReference(request), sha256(before))
    invalidateScopedReadTarget(other)
    assert.equal(resolveScopedReadReference(request), sha256(before))
    const newer = beginScopedVersionRead(targetPath)
    assert.equal(resolveScopedReadReference(request), null)
    assert.deepEqual(exposeScopedReadReference(raw, ticket), raw, 'a late older read cannot race the newer read')
    const renewed = exposeScopedReadReference(raw, newer).version_ref
    assert.notEqual(renewed, issued.version_ref)
    assert.equal(resolveScopedReadReference({ targetPath, reference: renewed }), sha256(before))
    invalidateScopedReadTarget(targetPath)
    assert.equal(resolveScopedReadReference({ targetPath, reference: renewed }), null)
    const sibling = beginScopedVersionRead(other)
    const active = exposeScopedReadReference({ ...raw, absolutePath: sibling.target.full }, sibling)
    const siblingRequest = { targetPath: other, reference: active.version_ref }
    assert.equal(resolveScopedReadReference(siblingRequest), raw.sha256)
    const pending = beginScopedVersionRead(targetPath)
    clearScopedReadReferences()
    assert.equal(resolveScopedReadReference(siblingRequest), null)
    assert.deepEqual(exposeScopedReadReference(raw, pending), raw, 'new steering cannot preserve pending old reads')
    return exposeScopedReadReference(raw, beginScopedVersionRead(targetPath))
  })
  withExistingFileEditPolicy(binding, () => {
    assert.equal(resolveScopedReadReference({ targetPath, reference: prior.version_ref, messages: [prior] }), null,
      'a restored, even genuine, transcript cannot mint an active read reference')
  })
})

test('existing full-SHA edits remain supported in the same scope', async () => {
  const result = await runFixture('full-sha', { useHash: true })
  assert.deepEqual(result.approved, [sha256(before)])
  assert.equal(result.dispatch, after)
})
