import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { clearVerifiedMutationTargets } from '../server/services/loop/heuristics/mutationVerification.js'
import { PROJECT_SCOPE_TARGET } from '../server/services/loop/heuristics/constants.js'
import { normalizeMutationTarget } from '../server/services/loop/heuristics/mutationClassification.js'
import {
  captureWorkspaceGitBaseline,
  restoreWorkspaceGitBaseline,
} from '../server/services/loop/workspaceFsBaseline.js'

// The workspace sentinel is the debt a command leaves when nobody can tell which
// files it touched (`node gen.js`). Any non-empty git diff used to clear it — a
// diff of the agent's own earlier, already verified edit included — even when
// the command's real output was an untracked file no diff shows.

const root = path.resolve('/work/project')
const diff = (file) => ({
  ok: true,
  repositoryRoot: root,
  executionCwd: root,
  diff: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b\n`,
})

test('real a and b folders retain their identity across file reads and Git diff headers', () => {
  for (const prefix of ['a', 'b']) {
    const target = prefix + '/app.js'
    for (const [name, result] of [
      ['read_file', { ok: true, path: target, content: 'updated' }],
      ['git_diff', diff(target)],
    ]) {
      const pending = new Set(['app.js', target])
      assert.equal(clearVerifiedMutationTargets(pending, { name, args: {} }, result, { projectDirectory: root }), true)
      assert.deepEqual([...pending], ['app.js'])
    }
  }
})

test('a diff of some tracked file clears that file but never the workspace sentinel', () => {
  const pending = new Set([PROJECT_SCOPE_TARGET, 'src/app.js'])
  assert.equal(clearVerifiedMutationTargets(pending, { name: 'git_diff', args: {} }, diff('src/app.js'), { projectDirectory: root }), true)
  assert.deepEqual([...pending], [PROJECT_SCOPE_TARGET], 'what node gen.js wrote is still unknown')
  // The same through a shell `git diff`.
  const viaShell = new Set([PROJECT_SCOPE_TARGET])
  clearVerifiedMutationTargets(viaShell, { name: 'run_command', args: { command: 'git diff' } },
    { ok: true, exitCode: 0, stdout: diff('README.md').diff, executionCwd: root }, { projectDirectory: root })
  assert.ok(viaShell.has(PROJECT_SCOPE_TARGET))
})

test('git status names what changed: the sentinel becomes those files, each still to verify', () => {
  const pending = new Set([PROJECT_SCOPE_TARGET])
  const status = { ok: true, root, clean: false, files: [{ status: '??', path: 'out.html' }, { status: ' M', path: 'src/app.js' }] }
  assert.equal(clearVerifiedMutationTargets(pending, { name: 'git_status', args: {} }, status, { projectDirectory: root }), true)
  assert.deepEqual([...pending].sort(), [
    normalizeMutationTarget(path.join(root, 'out.html')),
    normalizeMutationTarget(path.join(root, 'src/app.js')),
  ].sort())
})

test('nested Git inventory scopes readback and sends removed targets to absence verification', () => {
  const projectDirectory = path.join(root, 'site')
  const pending = new Set([PROJECT_SCOPE_TARGET])
  const pendingDeletionTargets = new Set()
  const status = { ok: true, root, files: [
    { status: ' M', path: 'site/index.html' },
    { status: ' D', path: 'site/obsolete.html' },
    { status: '??', path: 'other/private.txt' },
  ] }
  assert.equal(clearVerifiedMutationTargets(pending, { name: 'git_status' }, status, {
    projectDirectory, pendingDeletionTargets,
  }), true)
  assert.deepEqual([...pending], [normalizeMutationTarget(path.join(projectDirectory, 'index.html'))])
  assert.deepEqual([...pendingDeletionTargets], [normalizeMutationTarget(path.join(projectDirectory, 'obsolete.html'))])
})

test('a subproject status matches the repository baseline and leaves explicit write evidence pending', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-nested-git-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true })
  const projectDirectory = path.join(dir, 'app')
  fs.mkdirSync(projectDirectory)
  fs.writeFileSync(path.join(projectDirectory, 'before.txt'), 'before')
  const workspaceGitBaseline = captureWorkspaceGitBaseline(projectDirectory)
  const pending = new Set([PROJECT_SCOPE_TARGET, 'required.js'])
  const pendingDeletionTargets = new Set()
  const status = { ok: true, root: projectDirectory, files: [
    { status: '??', path: 'before.txt' }, { status: ' D', path: 'required.js' },
  ] }
  clearVerifiedMutationTargets(pending, { name: 'git_status' }, status, {
    projectDirectory, workspaceGitBaseline, pendingDeletionTargets,
  })
  assert.deepEqual([...pending], ['required.js'])
  assert.equal(pendingDeletionTargets.size, 0)
})

test('a clean git status leaves nothing open; another repository proves nothing', () => {
  const pending = new Set([PROJECT_SCOPE_TARGET])
  clearVerifiedMutationTargets(pending, { name: 'git_status', args: {} }, { ok: true, root, clean: true, files: [] }, { projectDirectory: root })
  assert.equal(pending.size, 0)
  const elsewhere = new Set([PROJECT_SCOPE_TARGET])
  assert.equal(clearVerifiedMutationTargets(elsewhere, { name: 'git_status', args: {} },
    { ok: true, root: path.resolve('/other/repo'), clean: true, files: [] }, { projectDirectory: root }), false)
  assert.ok(elsewhere.has(PROJECT_SCOPE_TARGET))
})

test('workspace git baseline skips unchanged pre-existing dirty files while still requiring newly created or re-modified files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-git-baseline-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true })
  git(['init'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(dir, 'unchanged-dirty.txt'), 'v1\n')
  fs.writeFileSync(path.join(dir, 'remodified-dirty.txt'), 'v1\n')
  git(['add', '.'])
  git(['commit', '-m', 'init'])

  // Pre-existing uncommitted & untracked files BEFORE the turn starts.
  fs.writeFileSync(path.join(dir, 'unchanged-dirty.txt'), 'v1-dirty-before-turn\n')
  fs.writeFileSync(path.join(dir, 'remodified-dirty.txt'), 'v1-dirty-before-turn\n')
  fs.writeFileSync(path.join(dir, 'preexisting-untracked.yml'), 'snapshot: 1\n')

  const baseline = restoreWorkspaceGitBaseline(captureWorkspaceGitBaseline(dir))
  assert.ok(baseline, 'expected valid git baseline snapshot')
  assert.equal(restoreWorkspaceGitBaseline({ version: 99, root: dir, files: {} }), null)

  // During the turn: create a new PPTX and modify one pre-existing dirty file.
  fs.writeFileSync(path.join(dir, 'deck.pptx'), 'fake-pptx-bytes')
  fs.writeFileSync(path.join(dir, 'remodified-dirty.txt'), 'v2-changed-during-turn-with-new-size\n')

  const pending = new Set([PROJECT_SCOPE_TARGET])
  const status = {
    ok: true,
    root: dir,
    clean: false,
    files: [
      { status: ' M', path: 'unchanged-dirty.txt' },
      { status: ' M', path: 'remodified-dirty.txt' },
      { status: '??', path: 'preexisting-untracked.yml' },
      { status: '??', path: 'deck.pptx' },
    ],
  }
  assert.equal(clearVerifiedMutationTargets(pending, { name: 'git_status', args: {} }, status, {
    projectDirectory: dir,
    workspaceGitBaseline: baseline,
  }), true)

  assert.deepEqual([...pending].sort(), [
    normalizeMutationTarget(path.join(dir, 'deck.pptx')),
    normalizeMutationTarget(path.join(dir, 'remodified-dirty.txt')),
  ].sort())
})
