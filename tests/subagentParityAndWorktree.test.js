import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { closeDb, createUser } from '../server/db.js'
import { selectChatToolSpecs } from '../server/services/chatToolSelection.js'
import { SERVER_TOOL_SPECS } from '../server/services/toolLoopRuntime.js'
import { getBuiltinSpec, getToolMetadata } from '../server/utils/toolSchemaCatalog.js'
import { validateToolCall } from '../server/utils/toolCallArguments.js'
import {
  SUBAGENT_TYPES,
  runSubagentBatch,
} from '../server/services/subagentRuntime.js'
import {
  configureSubagentBatchRunner,
} from '../server/services/subagentBatchRuntime.js'
import { runSubagent } from '../server/services/subagentRuntime.js'
import { withSubagentWorktree } from '../server/services/subagentWorktreeIsolation.js'
import {
  getProjectDirectory,
  grantLocalPath,
  resolveAuthorizedLocalPath,
} from '../server/services/localFileAccessService.js'
import { setWorkspaceTrust } from '../server/services/workspaceTrustService.js'

const USER = `subagent-parity-owner-${process.pid}`
createUser({ id: USER, email: `subagent-parity-${process.pid}@example.test` })

test.after(() => {
  configureSubagentBatchRunner(runSubagent)
  closeDb()
})

test('explore and plan subagents include read-only git and visual artifact tools without write capabilities', () => {
  for (const type of ['explore', 'plan']) {
    const names = SUBAGENT_TYPES[type].tools.map((spec) => spec?.function?.name)
    for (const expected of ['git_status', 'git_diff', 'git_log', 'git_blame', 'inspect_visual_artifact']) {
      assert.ok(names.includes(expected), `${type} should include ${expected}`)
    }
    for (const forbidden of ['write_file', 'edit_file', 'bash_exec', 'apply_patch']) {
      assert.equal(names.includes(forbidden), false, `${type} must not include ${forbidden}`)
    }
    for (const name of ['git_status', 'git_diff', 'git_log', 'git_blame', 'inspect_visual_artifact']) {
      assert.equal(getToolMetadata(name).isReadOnly, true, `${name} must be read-only`)
    }
  }
})

test('light mode retains read-only Agent and repo inspection tools on explicit read-only turns', () => {
  const prompt = '只读审查仓库结构，不要修改任何文件。'
  const selected = selectChatToolSpecs({
    prompt,
    userPrompt: prompt,
    specs: SERVER_TOOL_SPECS,
    loopPolicyMode: 'light',
  })
  const names = selected.map((spec) => spec.function.name)
  for (const expected of ['Agent', 'read_file', 'grep_code', 'find_files', 'git_status', 'git_diff', 'lsp', 'inspect_visual_artifact']) {
    assert.ok(names.includes(expected), `expected ${expected} on light read-only turn`)
  }
  for (const forbidden of ['write_file', 'edit_file', 'apply_patch', 'bash_exec']) {
    assert.equal(names.includes(forbidden), false, `must not expose ${forbidden} on explicit read-only turn`)
  }
})

test('Agent tool schema validates max_turns and isolation options on single and batch tasks', () => {
  const specs = [getBuiltinSpec('Agent')]
  assert.equal(
    validateToolCall({
      name: 'Agent',
      args: { subagent_type: 'general', prompt: 'Fix module', max_turns: 12, isolation: 'worktree' },
    }, specs),
    null,
  )
  assert.equal(
    validateToolCall({
      name: 'Agent',
      args: {
        tasks: [
          { subagent_type: 'explore', prompt: 'Inspect A', max_turns: 5 },
          { subagent_type: 'general', prompt: 'Edit B', isolation: 'worktree', max_turns: 15 },
        ],
      },
    }, specs),
    null,
  )
  assert.notEqual(
    validateToolCall({
      name: 'Agent',
      args: { subagent_type: 'general', prompt: 'Too many turns', max_turns: 99 },
    }, specs),
    null,
  )
  assert.notEqual(
    validateToolCall({
      name: 'Agent',
      args: { subagent_type: 'general', prompt: 'Bad isolation', isolation: 'sandbox' },
    }, specs),
    null,
  )
})

test('runSubagentBatch serializes shared-workspace general writers while running explore and worktree tasks concurrently', async (t) => {
  let activeSharedWriters = 0
  let maxSharedWriters = 0
  let activeConcurrentSafe = 0
  let maxConcurrentSafe = 0
  const seenOptions = []

  configureSubagentBatchRunner(async (opts) => {
    seenOptions.push({ type: opts.type, isolation: opts.isolation, maxTurns: opts.maxTurns })
    const isSharedWriter = opts.type === 'general' && opts.isolation !== 'worktree'
    if (isSharedWriter) {
      activeSharedWriters += 1
      maxSharedWriters = Math.max(maxSharedWriters, activeSharedWriters)
    } else {
      activeConcurrentSafe += 1
      maxConcurrentSafe = Math.max(maxConcurrentSafe, activeConcurrentSafe)
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
    if (isSharedWriter) activeSharedWriters -= 1
    else activeConcurrentSafe -= 1
    return { id: `run-${opts.description}`, status: 'completed', resultText: `done:${opts.description}` }
  })
  t.after(() => configureSubagentBatchRunner(runSubagent))

  const result = await runSubagentBatch({
    userId: USER,
    request: {
      tasks: [
        { subagent_type: 'general', description: 'writer-1', prompt: 'edit 1', max_turns: 8 },
        { subagent_type: 'general', description: 'writer-2', prompt: 'edit 2', max_turns: 10 },
        { subagent_type: 'explore', description: 'reader-1', prompt: 'read 1' },
        { subagent_type: 'general', description: 'wt-1', prompt: 'isolated edit', isolation: 'worktree' },
      ],
    },
  })

  assert.equal(result.ok, true)
  assert.equal(maxSharedWriters, 1, 'shared-workspace general subagents must never overlap')
  assert.ok(maxConcurrentSafe >= 2, 'explore and worktree-isolated subagents should run concurrently')
  assert.deepEqual(
    result.runs.map((r) => r.description),
    ['writer-1', 'writer-2', 'reader-1', 'wt-1'],
    'results must retain original task order',
  )
  assert.equal(seenOptions.find((o) => o.maxTurns === 8)?.isolation, 'inherit')
  assert.equal(seenOptions.find((o) => o.isolation === 'worktree')?.type, 'general')
})

test('withSubagentWorktree isolates edits in a detached git worktree, captures diff, and cleans up cleanly', async (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-wt-repo-'))
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-non-git-'))
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true })
    fs.rmSync(nonGitDir, { recursive: true, force: true })
  })

  execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true })
  execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repoDir, windowsHide: true })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, windowsHide: true })
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const v = 1\n')
  execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true })

  grantLocalPath({ userId: USER, rootPath: repoDir, accessMode: 'read_write' })
  setWorkspaceTrust({ userId: USER, rootPath: repoDir, trusted: true, confirmation: 'TRUST_WORKSPACE_CONFIG' })
  grantLocalPath({ userId: USER, rootPath: nonGitDir, accessMode: 'read_write' })

  let worktreeObservedDir = ''
  const { value, worktree } = await withSubagentWorktree({
    userId: USER,
    runId: 'wt-test-1',
    isolation: 'worktree',
    parentDirectory: repoDir,
  }, async () => {
    worktreeObservedDir = getProjectDirectory({ userId: USER })
    assert.notEqual(path.resolve(worktreeObservedDir), path.resolve(repoDir))
    const resolved = resolveAuthorizedLocalPath({ userId: USER, rawPath: 'app.js', write: true })
    assert.equal(resolved.source, 'subagent_worktree')
    fs.writeFileSync(resolved.fullPath, 'export const v = 2\n')
    return 'isolated-ok'
  })

  assert.equal(value, 'isolated-ok')
  assert.equal(worktree.isolated, true)
  assert.equal(worktree.cleanedUp, true)
  assert.ok(worktree.changedFiles.some((line) => line.includes('app.js')))
  assert.match(worktree.patch, /\+export const v = 2/)
  assert.equal(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), 'export const v = 1\n', 'parent repo must remain untouched')
  assert.equal(fs.existsSync(worktreeObservedDir), false, 'temporary worktree must be cleaned up')

  await assert.rejects(
    () => withSubagentWorktree({
      userId: USER,
      runId: 'wt-non-git',
      isolation: 'worktree',
      parentDirectory: nonGitDir,
    }, async () => 'nope'),
    (error) => error?.code === 'SUBAGENT_WORKTREE_UNAVAILABLE',
  )
})
