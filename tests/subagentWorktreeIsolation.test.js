import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { closeDb, createUser } from '../server/db.js'
import { getProjectDirectory, grantLocalPath } from '../server/services/localFileAccessService.js'
import { withSubagentWorktree } from '../server/services/subagentWorktreeIsolation.js'

let sequence = 0

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
}).toString('utf8').trim()
const file = (directory, name, data) => fs.writeFileSync(path.join(directory, name), data)
const sha256 = data => createHash('sha256').update(data).digest('hex')

test.after(() => closeDb())

function fixture(t, { subtreeOnly = false } = {}) {
  const tempDir = fs.realpathSync(os.tmpdir())
  const prefix = 'gugo-isolated-delivery-'
  const root = fs.mkdtempSync(path.join(tempDir, prefix))
  const repo = path.join(root, 'parent')
  const app = path.join(root, 'data')
  fs.mkdirSync(repo)
  fs.mkdirSync(app)
  const priorAppData = process.env.APP_DATA_DIR
  process.env.APP_DATA_DIR = app
  t.after(() => {
    if (priorAppData !== undefined) process.env.APP_DATA_DIR = priorAppData
    else delete process.env.APP_DATA_DIR
    assert.equal(path.dirname(root), tempDir)
    assert.ok(path.basename(root).startsWith(prefix))
    assert.equal(fs.realpathSync(root), root)
    fs.rmSync(root, { recursive: true, force: true })
  })

  git(repo, 'init')
  git(repo, 'config', 'user.name', 'Isolated Fixture')
  git(repo, 'config', 'user.email', 'isolated@example.test')
  git(repo, 'config', 'core.autocrlf', 'false')
  fs.mkdirSync(path.join(repo, 'subdir'))
  file(path.join(repo, 'subdir'), 'child.txt', 'child source\n')
  file(repo, '.gitignore', 'ignored-*\n')
  file(repo, 'index-and-work.txt', 'base source\n')
  file(repo, 'parent.txt', 'base parent\n')
  file(repo, 'delete.txt', 'delete me\n')
  file(repo, 'image.bin', Buffer.from([0, 10, 122, 255]))
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'fixture base')
  const userId = 'isolated-fixture-' + process.pid + '-' + ++sequence
  createUser({ id: userId, email: userId + '@example.test' })
  const parentDirectory = subtreeOnly ? path.join(repo, 'subdir') : repo
  grantLocalPath({ userId, rootPath: parentDirectory, accessMode: 'read_write' })
  const run = operation => withSubagentWorktree({
    userId, runId: 'fixture', isolation: 'worktree', parentDirectory,
  }, () => operation(getProjectDirectory({ userId })))
  return { root, repo, app, run, base: git(repo, 'rev-parse', 'HEAD') }
}

function assertArtifact(app, artifact) {
  const name = path.join(app, artifact.relativePath)
  const bytes = fs.readFileSync(name)
  assert.equal(bytes.length, artifact.bytes)
  assert.equal(sha256(bytes), artifact.sha256)
  return name
}

function verifyInScratchDirectory(ctx, patch, name) {
  const fresh = path.join(ctx.root, name)
  git(ctx.root, 'clone', '--no-local', '--config', 'core.autocrlf=false', ctx.repo, fresh)
  assert.equal(git(fresh, 'rev-parse', 'HEAD'), ctx.base)
  git(fresh, 'apply', '--check', '--binary', patch)
  git(fresh, 'apply', '--binary', patch)
  return fresh
}

test('isolated delivery keeps complete final and separate staged patches after cleanup', async (t) => {
  const ctx = fixture(t)
  file(ctx.repo, 'parent.txt', 'parent staged state\n')
  git(ctx.repo, 'add', 'parent.txt')
  file(ctx.repo, 'parent.txt', 'parent working state\n')
  file(ctx.repo, 'ignored-parent-only', 'synthetic parent-only credential example')
  file(ctx.repo, 'parent-untracked.txt', 'parent work only\n')
  const parentIndex = fs.readFileSync(path.join(ctx.repo, '.git', 'index'))
  const parentStatus = git(ctx.repo, 'status', '--porcelain=v1', '--untracked-files=all')
  const gitBranch = git(ctx.repo, 'symbolic-ref', 'HEAD')
  const blob = Buffer.from([0, 42, 252, 12, 0, 5, 211])
  const longText = 'long line\n'.repeat(240_000) + 'last line not in the preview\n'
  let isolated

  const { value, worktree } = await ctx.run(dir => {
    isolated = dir
    assert.equal(fs.readFileSync(path.join(dir, 'parent.txt'), 'utf8'), 'base parent\n')
    assert.equal(fs.existsSync(path.join(dir, 'ignored-parent-only')), false)
    assert.equal(fs.existsSync(path.join(dir, 'parent-untracked.txt')), false)
    file(dir, 'index-and-work.txt', 'staged version\n')
    git(dir, 'add', 'index-and-work.txt')
    file(dir, 'index-and-work.txt', 'final version\n')
    git(dir, 'rm', 'delete.txt')
    file(dir, 'image.bin', blob)
    file(dir, '星盘.txt', longText)
    return 'fixture ok'
  })

  assert.equal(value, 'fixture ok')
  assert.equal(worktree.cleanedUp, true)
  assert.equal(fs.existsSync(isolated), false)
  assert.deepEqual(worktree.base, { kind: 'committed_head', commit: ctx.base, parentDirty: true })
  assert.equal(worktree.patchTruncated, true)
  assert.doesNotMatch(worktree.patch, /last line not in the preview/u)
  assert.equal(worktree.delivery.status, 'retained_patch')
  assert.equal(worktree.delivery.applied, false)
  assert.equal(worktree.delivery.stagedState, 'retained_patch')
  assert.ok(worktree.delivery.patch.bytes > 2 * 1024 * 1024)
  const patch = assertArtifact(ctx.app, worktree.delivery.patch)
  const staged = assertArtifact(ctx.app, worktree.delivery.indexPatch)
  assert.match(fs.readFileSync(patch, 'utf8'), /GIT binary patch/u)
  const delivered = verifyInScratchDirectory(ctx, patch, 'verification-final')
  const stagedView = verifyInScratchDirectory(ctx, staged, 'verification-staged')
  assert.deepEqual(fs.readFileSync(path.join(delivered, 'image.bin')), blob)
  assert.equal(sha256(fs.readFileSync(path.join(delivered, '星盘.txt'))), sha256(longText))
  assert.equal(fs.readFileSync(path.join(delivered, 'index-and-work.txt'), 'utf8'), 'final version\n')
  assert.equal(fs.readFileSync(path.join(stagedView, 'index-and-work.txt'), 'utf8'), 'staged version\n')
  assert.equal(fs.existsSync(path.join(delivered, 'delete.txt')), false)
  assert.equal(fs.existsSync(path.join(stagedView, 'delete.txt')), false)
  assert.equal(fs.existsSync(path.join(stagedView, '星盘.txt')), false)

  assert.deepEqual(fs.readFileSync(path.join(ctx.repo, '.git', 'index')), parentIndex)
  assert.equal(git(ctx.repo, 'status', '--porcelain=v1', '--untracked-files=all'), parentStatus)
  assert.equal(git(ctx.repo, 'symbolic-ref', 'HEAD'), gitBranch)
  assert.equal(git(ctx.repo, 'rev-parse', 'HEAD'), ctx.base)
  assert.equal(git(ctx.repo, 'for-each-ref', '--format=%(refname)'), gitBranch)
})

test('a patch storage failure preserves the only isolated copy', async (t) => {
  const ctx = fixture(t)
  const worktreeStore = path.join(ctx.app, 'subagent-worktrees')
  fs.mkdirSync(worktreeStore)
  file(worktreeStore, 'retained', 'fixture blocks publication')
  const { worktree } = await ctx.run(dir => file(dir, 'untracked-recovery.txt', 'only existing copy\n'))
  assert.equal(worktree.cleanedUp, false)
  assert.equal(worktree.delivery.status, 'retained_worktree')
  assert.equal(worktree.delivery.applied, false)
  assert.equal(worktree.delivery.patch, undefined)
  const retained = path.join(worktreeStore, worktree.delivery.recoveryId)
  assert.equal(fs.readFileSync(path.join(retained, 'untracked-recovery.txt'), 'utf8'), 'only existing copy\n')
  assert.equal(fs.existsSync(path.join(ctx.repo, 'untracked-recovery.txt')), false)
})

test('worktree edits ending in a failed operation still get a recovery receipt', async (t) => {
  const ctx = fixture(t)
  const original = new Error('synthetic operation failure')
  await assert.rejects(ctx.run(dir => {
    file(dir, 'recovered.txt', 'completed before failure\n')
    throw original
  }), error => {
    assert.equal(error, original)
    assert.equal(error.worktree.delivery.applied, false)
    assertArtifact(ctx.app, error.worktree.delivery.patch)
    assert.equal(error.worktree.cleanedUp, true)
    return true
  })
})

test('sensitive or ignored worktree files are not copied into patch previews or discarded', async (t) => {
  const ctx = fixture(t)
  const { worktree } = await ctx.run(dir => {
    file(dir, '.env', 'SYNTHETIC_FIXTURE=private-child-value\n')
    file(dir, 'ignored-unused', 'potential user output\n')
  })
  assert.equal(worktree.delivery.status, 'retained_worktree')
  assert.equal(worktree.cleanedUp, false)
  assert.equal(worktree.patch, '')
  assert.deepEqual(worktree.changedFiles, [])
  assert.doesNotMatch(JSON.stringify(worktree), /private-child-value/u)
  assert.ok(fs.existsSync(path.join(ctx.app, 'subagent-worktrees', worktree.delivery.recoveryId, '.env')))
})

test('a subtree-only grant cannot clone a repository outside the grant', async (t) => {
  const ctx = fixture(t, { subtreeOnly: true })
  await assert.rejects(ctx.run(() => assert.fail('no isolated operation should run')))
  assert.equal(fs.existsSync(path.join(ctx.app, 'subagent-worktrees')), false)
  assert.equal(git(ctx.repo, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1)
})
