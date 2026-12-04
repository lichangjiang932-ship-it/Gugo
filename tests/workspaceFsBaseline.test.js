import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  captureWorkspaceFsBaseline,
  diffWorkspaceFsBaseline,
  restoreWorkspaceFsBaseline,
} from '../server/services/loop/workspaceFsBaseline.js'
import {
  verifySingleDeletionTargetOnDisk,
  verifySingleMutationTargetOnDisk,
} from '../server/services/loop/lightMutationDiskVerifier.js'
import { PROJECT_SCOPE_TARGET } from '../server/services/loop/heuristics/constants.js'

test('workspaceFsBaseline captures non-Git trees, skips Git repos, and validates restored checkpoints', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-fs-baseline-'))
  try {
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const a = 1\n', 'utf8')
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'dep.js'), 'ignored\n', 'utf8')
    fs.mkdirSync(path.join(dir, 'coverage', 'lcov'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'coverage', 'lcov', 'index.html'), 'ignored\n', 'utf8')
    fs.mkdirSync(path.join(dir, '.turbo'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.turbo', 'cache.bin'), 'ignored\n', 'utf8')

    const baseline = captureWorkspaceFsBaseline(dir)
    assert.ok(baseline)
    assert.equal(baseline.version, 1)
    assert.equal(baseline.truncated, false)
    assert.equal(Object.keys(baseline.files).length, 1)

    const restored = restoreWorkspaceFsBaseline(structuredClone(baseline))
    assert.deepEqual(restored, baseline)
    assert.equal(restoreWorkspaceFsBaseline({ version: 2, root: dir, truncated: false, files: {} }), null)
    assert.equal(restoreWorkspaceFsBaseline({ version: 1, root: dir, truncated: 'no', files: {} }), null)

    // Git repositories (and nested subdirectories inside them) must return null so workspaceGitBaseline owns them.
    fs.mkdirSync(path.join(dir, '.git'))
    fs.mkdirSync(path.join(dir, 'packages', 'subapp'), { recursive: true })
    assert.equal(captureWorkspaceFsBaseline(dir), null)
    assert.equal(captureWorkspaceFsBaseline(path.join(dir, 'packages', 'subapp')), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('workspaceFsBaseline detects created/modified/deleted files and fails closed on truncation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-fs-diff-'))
  try {
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'same\n', 'utf8')
    fs.writeFileSync(path.join(dir, 'edit.txt'), 'before\n', 'utf8')
    fs.writeFileSync(path.join(dir, 'remove.txt'), 'bye\n', 'utf8')

    const baseline = captureWorkspaceFsBaseline(dir)
    fs.writeFileSync(path.join(dir, 'edit.txt'), 'after-longer-content\n', 'utf8')
    fs.writeFileSync(path.join(dir, 'created.txt'), 'hello\n', 'utf8')
    fs.unlinkSync(path.join(dir, 'remove.txt'))

    const diff = diffWorkspaceFsBaseline(dir, baseline)
    assert.equal(diff.ok, true)
    assert.deepEqual(diff.changed, ['created.txt', 'edit.txt'])
    assert.deepEqual(diff.deleted, ['remove.txt'])

    // Truncated baseline must fail closed and preserve exact reason through verifier.
    const truncated = captureWorkspaceFsBaseline(dir, { maxFiles: 1 })
    assert.equal(truncated.truncated, true)
    const truncatedDiff = diffWorkspaceFsBaseline(dir, truncated)
    assert.equal(truncatedDiff.ok, false)
    assert.equal(truncatedDiff.reason, 'fs_baseline_truncated')
    const truncatedVerify = await verifySingleMutationTargetOnDisk(PROJECT_SCOPE_TARGET, {
      projectDirectory: dir,
      workspaceFsBaseline: truncated,
    })
    assert.equal(truncatedVerify.verified, false)
    assert.equal(truncatedVerify.reason, 'fs_baseline_truncated')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('lightMutationDiskVerifier verifies non-Git shell outputs on disk and fails closed on corrupt Office or zero changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-nongit-verify-'))
  try {
    fs.writeFileSync(path.join(dir, 'source.txt'), 'orig\n', 'utf8')
    const baseline = captureWorkspaceFsBaseline(dir)

    // 1. Zero workspace changes must fail closed.
    const noChange = await verifySingleMutationTargetOnDisk(PROJECT_SCOPE_TARGET, {
      projectDirectory: dir,
      workspaceFsBaseline: baseline,
    })
    assert.equal(noChange.verified, false)

    // 2. Valid new output created by an unattributed shell command verifies on disk.
    fs.writeFileSync(path.join(dir, 'report.md'), '# Summary\nAll checks passed.\n', 'utf8')
    const verified = await verifySingleMutationTargetOnDisk(PROJECT_SCOPE_TARGET, {
      projectDirectory: dir,
      workspaceFsBaseline: baseline,
    })
    assert.equal(verified.verified, true)
    assert.equal(verified.reason, 'non_git_fs_baseline_verified')
    assert.equal(verified.filesChecked, 1)

    // 3. Corrupt Office file written by shell must still fail OOXML validation.
    fs.writeFileSync(path.join(dir, 'broken.docx'), 'not-a-valid-zip-ooxml-file', 'utf8')
    const corrupt = await verifySingleMutationTargetOnDisk(PROJECT_SCOPE_TARGET, {
      projectDirectory: dir,
      workspaceFsBaseline: baseline,
    })
    assert.equal(corrupt.verified, false)

    // 4. Non-Git shell deletion verifies once file is removed.
    fs.unlinkSync(path.join(dir, 'broken.docx'))
    fs.unlinkSync(path.join(dir, 'source.txt'))
    const deleted = verifySingleDeletionTargetOnDisk(PROJECT_SCOPE_TARGET, {
      projectDirectory: dir,
      workspaceFsBaseline: baseline,
    })
    assert.equal(deleted.verified, true)
    assert.equal(deleted.reason, 'non_git_fs_deletion_verified')
    assert.equal(deleted.deletedCount, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
