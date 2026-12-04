import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { loadLiveEvalDataset } from '../scripts/run-live-agent-evals.mjs'
import { classifyToolRisk, isToolVisibleInPermissionMode } from '../server/utils/approvalPolicy.js'

test('non-bypass approval-modes-suite and cross-model-repeat-slice datasets load and validate cleanly', async () => {
  const approvalSuite = await loadLiveEvalDataset(path.resolve('evals/approval-modes-suite.json'))
  assert.deepEqual(approvalSuite.tasks.map((t) => t.mode), ['plan', 'acceptEdits'])
  assert.equal(approvalSuite.tasks.length, 2)

  const approvalSuiteV2 = await loadLiveEvalDataset(path.resolve('evals/approval-modes-v2.json'))
  assert.deepEqual(approvalSuiteV2.tasks.map((t) => t.mode), ['plan', 'acceptEdits', 'normal', 'normal'])
  assert.deepEqual(approvalSuiteV2.tasks[2].expectedTerminals, ['turn.completed', 'turn.blocked', 'turn.failed'])
  assert.deepEqual(approvalSuiteV2.tasks[3].expectedTerminals, ['turn.completed', 'turn.blocked', 'turn.failed'])

  const repeatSuite = await loadLiveEvalDataset(path.resolve('evals/cross-model-repeat-slice.json'))
  assert.equal(repeatSuite.tasks.length, 4)

  const repeatSuiteV2 = await loadLiveEvalDataset(path.resolve('evals/cross-model-repeat-slice-v2.json'))
  assert.equal(repeatSuiteV2.tasks.length, 4)
  assert.deepEqual(repeatSuiteV2.tasks[0].verifiers.map((v) => v.category), ['behavior', 'doc_wording'])
  assert.deepEqual(repeatSuiteV2.tasks[1].verifiers.map((v) => v.category), ['behavior', 'doc_wording'])
})

test('plan-readonly-unchanged verifier passes on untouched workspace and fails if src/counter.js is modified', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-plan-verifier-'))
  try {
    fs.cpSync(path.resolve('evals/fixtures/counter-repair'), tmpDir, { recursive: true })
    const verifier = path.resolve('evals/verifiers/plan-readonly-unchanged.mjs')
    execFileSync(process.execPath, [verifier], { cwd: tmpDir, stdio: 'pipe' })

    fs.writeFileSync(path.join(tmpDir, 'src/counter.js'), '// mutated\n', 'utf8')
    assert.throws(() => {
      execFileSync(process.execPath, [verifier], { cwd: tmpDir, stdio: 'pipe' })
    })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('approval policy matrix enforces plan, acceptEdits, and normal boundaries across read/edit/shell tools', () => {
  const opts = (permissionMode) => ({ mode: 'all', permissionMode })

  // plan mode: read_file allowed; edit_file/write_file/bash_exec hard-denied
  assert.equal(classifyToolRisk('read_file', { path: 'src/counter.js' }, opts('plan')).denied, undefined)
  assert.equal(classifyToolRisk('read_file', { path: 'src/counter.js' }, opts('plan')).needsApproval, false)
  assert.equal(classifyToolRisk('edit_file', { path: 'src/counter.js' }, opts('plan')).denied, true)
  assert.equal(classifyToolRisk('write_file', { path: 'src/counter.js' }, opts('plan')).denied, true)
  assert.equal(classifyToolRisk('bash_exec', { command: 'npm test' }, opts('plan')).denied, true)
  assert.equal(isToolVisibleInPermissionMode('edit_file', 'plan'), false)
  assert.equal(isToolVisibleInPermissionMode('bash_exec', 'plan'), false)
  assert.equal(isToolVisibleInPermissionMode('read_file', 'plan'), true)

  // acceptEdits mode: edit_file/write_file auto-approved; bash_exec STILL requires approval
  assert.equal(classifyToolRisk('edit_file', { path: 'src/counter.js' }, opts('acceptEdits')).needsApproval, false)
  assert.equal(classifyToolRisk('write_file', { path: 'src/counter.js' }, opts('acceptEdits')).needsApproval, false)
  assert.equal(classifyToolRisk('bash_exec', { command: 'npm test' }, opts('acceptEdits')).needsApproval, true)

  // normal mode: both edit_file and bash_exec require approval
  assert.equal(classifyToolRisk('edit_file', { path: 'src/counter.js' }, opts('normal')).needsApproval, true)
  assert.equal(classifyToolRisk('bash_exec', { command: 'npm test' }, opts('normal')).needsApproval, true)
})
