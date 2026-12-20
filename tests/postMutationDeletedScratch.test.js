import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { clearVerifiedDeletionTargets } from '../server/services/loop/heuristics/mutationVerification.js'
import { recoverCleanupTargets } from '../server/services/loop/runtimeState.js'
import { canVerifyCleanup, forgetVerifiedCleanup } from '../server/services/loop/existingHtmlDelivery.js'
import { targetIsWithinDirectory } from '../server/services/loop/heuristics/mutationClassification.js'
import { verifyLightModePendingMutations } from '../server/services/loop/lightMutationDiskVerifier.js'
import { createRequestedMutationContract } from '../server/services/loop/requestedMutationContract.js'
import { runToolsLoop } from '../server/services/jobTools.js'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

test('old checkpoints recover only named cleanup hints after the last write and require the actual parent listing', () => {
  const root = path.join(os.tmpdir(), 'tree-project')
  const scope = { projectDirectory: root }
  const pending = new Set(['index.html', '_debug.html', '_other.html', '_check.js'])
  const pair = (id, name, args, result) => [
    { role: 'assistant', tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', name, tool_call_id: id, content: JSON.stringify(result) },
  ]
  const cleanup = pair('clean', 'bash_exec', {
    command: 'node -e "console.log(1)" && del /q index.html _debug.html _check.js 2>nul & dir /b *.html',
  }, { ok: true, exitCode: 0, cwd: root })
  const written = pair('write', 'write_file', { path: '_check.js' }, { ok: true, path: path.join(root, '_check.js') })
  let nextId = 0
  const nodeCleanup = (script, exitCode = 0) => pair('node-' + ++nextId, 'bash_exec', {
    command: `cd /d "${root}" && node -e "const fs=require('fs');${script}" && dir /b *.html`,
  }, { ok: exitCode === 0, exitCode, cwd: root })
  const batch = "const rm=['_debug.html','index.html'];for(const f of rm){try{fs.rmSync(f)}catch(e){}}fs.rmSync('_profile',{recursive:true});"
  const targets = new Set([...pending, '_profile'])
  const second = "for(const f of ['_check.js']){fs.unlinkSync(f)};fs.readFileSync('_other.html')"
  assert.deepEqual([...recoverCleanupTargets([...nodeCleanup(batch), ...nodeCleanup(second)], targets, scope)],
    ['_debug.html', '_profile', '_check.js'])
  assert.deepEqual([...recoverCleanupTargets([...nodeCleanup(batch, 1), ...nodeCleanup(second), ...written], targets, scope)], [])
  assert.deepEqual([...recoverCleanupTargets(nodeCleanup("console.log('fs.rmSync(123)');process.chdir('sub');fs.rmSync('_check.js')"), targets, scope)], [])
  assert.deepEqual([...recoverCleanupTargets([...written, ...cleanup], pending, scope)], ['_debug.html', '_check.js'])
  const candidates = recoverCleanupTargets([...cleanup, ...written], pending, scope)
  assert.deepEqual([...candidates], ['_debug.html'])
  const listing = { name: 'list_directory', args: { path: root } }
  const complete = { ok: true, path: root, entries: [], truncated: false }
  for (const invalid of [
    { path: root + '-other' }, { truncated: true }, { entries: [{ name: '_debug.html' }] },
    { ok: false }, { total: 20 }, { denied: true }, { entries: [{}] },
  ]) {
    assert.equal(clearVerifiedDeletionTargets(candidates, listing, { ...complete, ...invalid }, scope), false)
  }
  assert.equal(clearVerifiedDeletionTargets(candidates, listing, complete, scope), true)
  assert.equal(candidates.size, 0)
})

test('required, protected and sole pages survive cleanup while obsolete HTML aliases are retired together', () => {
  const root = path.join(os.tmpdir(), 'tree-project')
  const full = path.join(root, '_debug.html')
  const state = {
    executionScope: { projectDirectory: root },
    pendingCleanupTargets: new Set([full]), pendingMutationTargets: new Set([full, '_debug.html']),
    localHtmlReadSources: new Map([[full, 'old']]), localHtmlDeliveryTargets: new Set(['_debug.html']),
  }
  assert.equal(canVerifyCleanup(state, full), false)
  assert.equal(canVerifyCleanup({ ...state, deliveredArtifactTools: new Set(['create_html_app']) }, full), true)
  state.localHtmlDeliveryTargets.add('index.html')
  assert.equal(canVerifyCleanup({ ...state, exactWorkspaceTargetPaths: ['_debug.html'] }, full), false)
  for (const key of ['required', 'protectedPaths']) {
    const requestedMutationContract = { snapshot: () => ({ [key]: ['_debug.html'] }) }
    assert.equal(canVerifyCleanup({ ...state, requestedMutationContract }, full), false)
  }
  assert.equal(canVerifyCleanup(state, full), true)
  forgetVerifiedCleanup(state, full)
  assert.deepEqual([...state.localHtmlDeliveryTargets], ['index.html'])
  assert.equal(state.localHtmlReadSources.size + state.pendingMutationTargets.size + state.pendingCleanupTargets.size, 0)
})

test('targetIsWithinDirectory and clearVerifiedDeletionTargets clear descendants of deleted subdirectories', () => {
  const root = path.join(os.tmpdir(), 'gugo-ancestor-del-test')
  const nested = path.join(root, '.tmp-bisect', 'package.json')
  assert.equal(targetIsWithinDirectory(nested, root, { projectDirectory: root }), true)
  assert.equal(targetIsWithinDirectory(root, root, { projectDirectory: root }), false)

  const pending = new Set([nested, path.join(root, 'src', 'kept.js')])
  const truncatedResult = clearVerifiedDeletionTargets(
    pending,
    { name: 'list_directory', args: { path: root } },
    { ok: true, path: root, truncated: true, entries: [{ name: 'src' }] },
    { projectDirectory: root },
  )
  assert.equal(truncatedResult, false)
  assert.equal(pending.has(nested), true)

  const completeResult = clearVerifiedDeletionTargets(
    pending,
    { name: 'list_directory', args: { path: root } },
    { ok: true, path: root, truncated: false, entries: [{ name: 'src' }, { name: 'package.json' }] },
    { projectDirectory: root },
  )
  assert.equal(completeResult, true)
  assert.equal(pending.has(nested), false, 'absent ancestor subdir proves descendant was deleted')
  assert.equal(pending.has(path.join(root, 'src', 'kept.js')), true, 'existing subdir entry must NOT clear descendants')
})

test('lightMutationDiskVerifier reconciles ephemeral scratch files deleted by a subsequent cleanup command while keeping missing deliverables fail-closed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-light-scratch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const realFile = path.join(dir, 'src.js')
  const scratchFile = path.join(dir, '.tmp-bisect', 'package.json')
  fs.writeFileSync(realFile, 'export const ok = true\n', 'utf8')

  const convo = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: realFile }) } }],
    },
    {
      role: 'tool',
      name: 'write_file',
      tool_call_id: 'w1',
      content: JSON.stringify({ ok: true, path: realFile, sha256: sha256('export const ok = true\n') }),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'w2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: scratchFile }) } }],
    },
    {
      role: 'tool',
      name: 'write_file',
      tool_call_id: 'w2',
      content: JSON.stringify({ ok: true, path: scratchFile, sha256: sha256('{}') }),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'del1', type: 'function', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'rmdir /s /q .tmp-bisect && git status --short' }) } }],
    },
    {
      role: 'tool',
      name: 'bash_exec',
      tool_call_id: 'del1',
      content: JSON.stringify({ ok: true, exitCode: 0, stdout: 'M src.js\n' }),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'chk1', type: 'function', function: { name: 'run_project_check', arguments: JSON.stringify({ check: 'test' }) } }],
    },
    {
      role: 'tool',
      name: 'run_project_check',
      tool_call_id: 'chk1',
      content: JSON.stringify({ ok: true, exitCode: 0, passed: true, verificationVerdict: 'passed' }),
    },
  ]

  // Positive case: ephemeral scratch deleted after write while real edit verified on disk -> clears cleanly
  const pending = new Set([realFile, scratchFile])
  const state = {
    loopPolicyMode: 'light',
    verificationProjectDirectory: dir,
    pendingMutationTargets: pending,
    pendingDeletionTargets: new Set(),
    exactWorkspaceTargetPaths: [],
    requestedMutationContract: createRequestedMutationContract({ text: '', scope: { projectDirectory: dir }, enabled: false }),
    convo,
    job: { userId: null },
    hasPendingTaskVerificationRepair: () => false,
  }
  const verified = await verifyLightModePendingMutations(state)
  assert.equal(verified.failedTargets.length, 0)
  assert.equal(pending.size, 0)

  // Negative case 1: NO deletion command ran after write -> missing_on_disk MUST stay fail-closed
  const pendingNoDel = new Set([realFile, scratchFile])
  const noDelResult = await verifyLightModePendingMutations({
    ...state,
    pendingMutationTargets: pendingNoDel,
    convo: convo.slice(0, 4),
  })
  assert.equal(noDelResult.failedTargets.length, 1)
  assert.equal(noDelResult.failedTargets[0].reason, 'missing_on_disk')
  assert.equal(pendingNoDel.has(scratchFile), true)

  // Negative case 2: explicitly requested target deleted -> MUST stay fail-closed (no false completion)
  const pendingRequired = new Set([realFile, scratchFile])
  const requiredResult = await verifyLightModePendingMutations({
    ...state,
    pendingMutationTargets: pendingRequired,
    exactWorkspaceTargetPaths: [scratchFile],
  })
  assert.equal(requiredResult.failedTargets.length, 1)
  assert.equal(requiredResult.failedTargets[0].reason, 'missing_on_disk')
  assert.equal(pendingRequired.has(scratchFile), true)
})

test('runToolsLoop completes without post_mutation_verification_missing when a bisection scratch directory is cleaned up with compound rmdir', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-loop-scratch-e2e-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const appFile = path.join(dir, 'app.js')
  const scratchDir = path.join(dir, '.tmp-bisect')
  const scratchPkg = path.join(scratchDir, 'package.json')
  fs.writeFileSync(appFile, 'export const v = 1\n', 'utf8')

  let turn = 0
  const toolSpecs = ['read_file', 'write_file', 'bash_exec', 'list_directory', 'run_project_check'].map((name) => ({
    type: 'function',
    function: { name, parameters: { type: 'object', properties: {} } },
  }))
  const res = await runToolsLoop({
    job: {
      id: 'scratch-e2e',
      userId: 'owner',
      origin: 'chat',
      prompt: 'Fix the bug in app.js and verify tests pass.',
      userPrompt: 'Fix the bug in app.js and verify tests pass.',
    },
    step: { id: 'step-1', kind: 'chat' },
    messages: [{ role: 'user', content: 'Fix the bug in app.js and verify tests pass.' }],
    toolSpecs,
    loopPolicyMode: 'light',
    outputDirectoryContext: { projectDirectory: dir },
    enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'approved-scratch-e2e' }),
    maxIters: 8,
    runModel: async () => {
      turn += 1
      if (turn === 1) {
        return { content: '', toolCalls: [{ id: 'c0', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: appFile }) } }] }
      }
      if (turn === 2) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: appFile, content: 'export const v = 2\n' }) } },
            { id: 'c2', type: 'function', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'mkdir .tmp-bisect && echo {} > .tmp-bisect/package.json' }) } },
          ],
        }
      }
      if (turn === 3) {
        return {
          content: '',
          toolCalls: [
            { id: 'c3', type: 'function', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'rmdir /s /q .tmp-bisect && git status --short' }) } },
            { id: 'c4', type: 'function', function: { name: 'run_project_check', arguments: JSON.stringify({ check: 'test', cwd: '.' }) } },
          ],
        }
      }
      return { content: 'Fixed app.js and verified all tests pass.', toolCalls: [] }
    },
    executeTool: async ({ name, args }) => {
      if (name === 'read_file') {
        const content = fs.readFileSync(args.path, 'utf8')
        return { ok: true, path: args.path, content, totalLines: 1, returnedLines: 1, sha256: sha256(content) }
      }
      if (name === 'write_file') {
        fs.writeFileSync(args.path, args.content, 'utf8')
        return { ok: true, path: args.path, sha256: sha256(args.content), changedPaths: [args.path] }
      }
      if (name === 'bash_exec' && args.command.includes('mkdir')) {
        fs.mkdirSync(scratchDir, { recursive: true })
        fs.writeFileSync(scratchPkg, '{}', 'utf8')
        return { ok: true, exitCode: 0, stdout: '', changedPaths: [scratchPkg] }
      }
      if (name === 'bash_exec' && args.command.includes('rmdir')) {
        fs.rmSync(scratchDir, { recursive: true, force: true })
        return { ok: true, exitCode: 0, cwd: dir, stdout: 'M app.js\n' }
      }
      if (name === 'run_project_check') {
        return { ok: true, exitCode: 0, stdout: 'all tests passed', passed: true, verificationVerdict: 'passed' }
      }
      return { ok: true }
    },
  })
  assert.equal(res.incomplete, undefined, JSON.stringify(res))
  assert.equal(res.text, 'Fixed app.js and verified all tests pass.')
  assert.equal(turn, 4, 'should complete immediately without false-negative retry loop')
})

test('apply_patch Delete File and inline Python/Node removal reconcile deleted scratch files cleanly', async (t) => {
  const {
    extractMutationTargets,
    extractPatchDeletionTargets,
    looksLikeDeletionCommand,
  } = await import('../server/services/loop/heuristics/deletionTargets.js')

  assert.equal(looksLikeDeletionCommand('python -c "import os; os.remove(\'tmp_harness.py\')"'), true)
  assert.equal(looksLikeDeletionCommand('python -c "from pathlib import Path; Path(\'tmp.py\').unlink()"'), true)
  assert.equal(looksLikeDeletionCommand('node -e "fs.unlinkSync(\'tmp.mjs\')"'), true)

  const patchCall = {
    name: 'apply_patch',
    args: { patch: '*** Begin Patch\n*** Update File: app.py\n@@\n-1\n+2\n*** Delete File: tmp_harness.py\n*** End Patch' },
  }
  const patchResult = {
    ok: true,
    changedPaths: ['app.py', 'tmp_harness.py'],
    changes: [
      { op: 'update', path: 'app.py', sha256: sha256('2\n') },
      { op: 'delete', path: 'tmp_harness.py' },
    ],
  }
  const deletions = extractPatchDeletionTargets(patchCall, patchResult)
  const mutations = extractMutationTargets(patchCall, patchResult)
  assert.deepEqual([...deletions], ['tmp_harness.py'])
  assert.deepEqual([...mutations], ['app.py'])

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-patch-del-scratch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const appPy = path.join(dir, 'app.py')
  const tmpPy = path.join(dir, 'tmp_harness.py')
  fs.writeFileSync(appPy, 'x = 2\n', 'utf8')

  const pending = new Set([appPy, tmpPy])
  const verified = await verifyLightModePendingMutations({
    loopPolicyMode: 'light',
    verificationProjectDirectory: dir,
    pendingMutationTargets: pending,
    pendingDeletionTargets: new Set([tmpPy]),
    exactWorkspaceTargetPaths: [],
    requestedMutationContract: createRequestedMutationContract({ text: '', scope: { projectDirectory: dir }, enabled: false }),
    convo: [
      { role: 'assistant', content: '', tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: tmpPy }) } }] },
      { role: 'tool', name: 'write_file', tool_call_id: 'w1', content: JSON.stringify({ ok: true, path: tmpPy, sha256: sha256('pass') }) },
      { role: 'assistant', content: '', tool_calls: [{ id: 'p1', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify(patchCall.args) } }] },
      { role: 'tool', name: 'apply_patch', tool_call_id: 'p1', content: JSON.stringify({ ok: true, changedPaths: [appPy, tmpPy], changes: [{ op: 'update', path: appPy, sha256: sha256('x = 2\n') }, { op: 'delete', path: tmpPy }] }) },
    ],
    job: { userId: null },
    hasPendingTaskVerificationRepair: () => false,
  })
  assert.equal(verified.failedTargets.length, 0)
  assert.equal(pending.size, 0)
})
