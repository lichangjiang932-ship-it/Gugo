import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { createMutationContentBinding, PATCH_DIGEST_UNAVAILABLE } from '../server/services/loop/runtime-recordMutationEvidence.js'
import { verifyLightModePendingMutations } from '../server/services/loop/lightMutationDiskVerifier.js'
import { PROJECT_SCOPE_TARGET } from '../server/services/loop/heuristics/constants.js'
import { clearVerifiedMutationTargets } from '../server/services/loop/heuristics/mutationVerification.js'

// A read-back used to clear a file's verification debt by path alone: a write
// that "succeeded" but left the file truncated or empty was verified by any read.

const WROTE = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const read = (sha256) => ({ ok: true, path: 'src/app.js', content: 'x', totalLines: 1, returnedLines: 1, offset: 0, sha256 })

test('a read-back clears a write only when it finds the bytes the write reported', () => {
  const binding = createMutationContentBinding()
  binding.observe(['src/app.js'], { ok: true, sha256: WROTE })
  const pending = new Set(['src/app.js'])
  const call = { name: 'read_file', args: { path: 'src/app.js' } }
  assert.equal(clearVerifiedMutationTargets(pending, call, read(OTHER), { contentBinding: binding }), false)
  assert.ok(pending.has('src/app.js'), 'different bytes on disk: the write is not verified')
  assert.equal(clearVerifiedMutationTargets(pending, call, read(WROTE), { contentBinding: binding }), true)
  assert.equal(pending.size, 0)
})

test('a known content mismatch stays pending across a checkpoint, diff and project pass until the exact bytes are verified', () => {
  const file = 'src/app.js'
  const projectDirectory = path.resolve('project')
  const binding = createMutationContentBinding()
  binding.observe([file], { sha256: WROTE })
  const pending = new Set([file])
  const call = { name: 'read_file', args: { path: file } }
  assert.equal(clearVerifiedMutationTargets(pending, call, read(OTHER), { contentBinding: binding }), false)
  const restored = createMutationContentBinding(binding.serialize(), binding.mismatches())
  const options = { projectDirectory, contentBinding: restored }
  assert.equal(clearVerifiedMutationTargets(pending, { name: 'git_diff', args: { path: file } },
    { ok: true, diff: 'diff --git a/src/app.js b/src/app.js\n+wrong' }, options), false)
  assert.equal(clearVerifiedMutationTargets(pending, { name: 'run_project_check', args: { check: 'test' } },
    { ok: true, cwd: projectDirectory, passed: true, exitCode: 0 }, options), false)
  assert.deepEqual([...pending], [file])
  assert.equal(clearVerifiedMutationTargets(pending, call, read(WROTE), options), true)
  assert.deepEqual(restored.mismatches(), [])
})

test('a mutation that reports no digest keeps the path rule; a later digest replaces it', () => {
  const binding = createMutationContentBinding()
  binding.observe(['src/app.js'], { ok: true, sha256: WROTE })
  binding.observe(['src/app.js'], { ok: true, exitCode: 0 })
  assert.equal(binding.readMatches('src/app.js', read(OTHER)), true, 'a script rewrote it; there is no intent to compare against')
  binding.observe(['src/a.js', 'src/b.js'], { ok: true, sha256: WROTE })
  assert.equal(binding.expectedDigest('src/a.js'), null, 'one digest says nothing about each of several files')
})

test('modern patch receipts update matching aliases but preserve the expected digest across no-ops', () => {
  const scope = { projectDirectory: path.resolve('project') }
  const relative = 'src/app.js'
  const absolute = path.join(scope.projectDirectory, relative)
  const binding = createMutationContentBinding()
  binding.observe([relative], { ok: true, sha256: WROTE }, scope)
  binding.observe([absolute], { ok: true, writtenFileDigests: [] }, scope)
  assert.equal(binding.expectedDigest(relative), WROTE)
  binding.observe([absolute], { ok: true, writtenFileDigests: [{ path: absolute, displayPath: relative, sha256: OTHER }] }, scope)
  assert.equal(binding.expectedDigest(relative), OTHER)
  assert.equal(binding.expectedDigest(absolute), OTHER)
  binding.observe([absolute], { ok: true, dry_run: true,
    writtenFileDigests: [{ path: absolute, displayPath: relative, sha256: WROTE }] }, scope)
  assert.equal(binding.expectedDigest(relative), OTHER)
})

test('an incomplete patch receipt survives a checkpoint as a verification blocker', async () => {
  const binding = createMutationContentBinding()
  binding.markUnavailable(PROJECT_SCOPE_TARGET)
  const restored = createMutationContentBinding(binding.serialize())
  assert.equal(restored.readMatches(PROJECT_SCOPE_TARGET, read(WROTE)), false)
  const pending = new Set([PROJECT_SCOPE_TARGET])
  const projectDirectory = path.resolve('project')
  assert.equal(clearVerifiedMutationTargets(pending, { name: 'git_status' }, { ok: true, root: projectDirectory, files: [] },
    { projectDirectory, contentBinding: restored }), false)
  for (const name of ['run_project_check', 'run_test']) {
    const projectCheck = { ok: true, cwd: projectDirectory, passed: true, verificationVerdict: 'passed' }
    const call = { name, args: { cwd: projectDirectory, ...(name === 'run_test' ? { command: 'npm test' } : { check: 'test' }) } }
    assert.equal(clearVerifiedMutationTargets(new Set([PROJECT_SCOPE_TARGET]), call,
      projectCheck, { projectDirectory }), true, 'the valid check reaches the standard workspace verification path')
    assert.equal(clearVerifiedMutationTargets(pending, call, projectCheck,
      { projectDirectory, contentBinding: restored }), false, 'a successful test does not recover an incomplete write receipt')
  }
  const result = await verifyLightModePendingMutations({ loopPolicyMode: 'light', pendingMutationTargets: pending,
    convo: [], mutationContentBinding: restored, verificationProjectDirectory: projectDirectory })
  assert.equal(result.verifiedCount, 0)
  assert.deepEqual(result.failedTargets, [{ target: PROJECT_SCOPE_TARGET, verified: false, reason: PATCH_DIGEST_UNAVAILABLE }])
  assert.ok(pending.has(PROJECT_SCOPE_TARGET))
})

test('the expectation survives a checkpoint and ignores malformed entries', () => {
  const binding = createMutationContentBinding()
  binding.observe(['src/app.js'], { ok: true, sha256: WROTE })
  const restored = createMutationContentBinding({ ...binding.serialize(), 'src/bad.js': 'not-a-digest' })
  assert.equal(restored.expectedDigest('src/app.js'), WROTE)
  assert.equal(restored.expectedDigest('src/bad.js'), null)
})
