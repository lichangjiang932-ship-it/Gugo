import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { isArtifactOnlyRequest } from '../server/services/chatToolSelection.js'
import { extractMutationTargets, extractPatchDeletionTargets } from '../server/services/loop/heuristics/deletionTargets.js'
import { commandCheckDescriptors } from '../server/services/loop/taskVerificationCheckScope.js'
import { verifySingleDeletionTargetOnDisk, verifySingleMutationTargetOnDisk } from '../server/services/loop/lightMutationDiskVerifier.js'
import { captureWorkspaceGitBaseline } from '../server/services/loop/workspaceFsBaseline.js'
import { auditFinalAnswerClaims, buildFinalAnswerEvidenceSnapshot } from '../server/services/loop/finalAnswerEvidenceReview.js'
import { normalizeTaskVerificationDetails } from '../server/services/turnTerminalProjection.js'
import { extractObjectiveRequirements, verifyRequirementEvidenceCoverage } from '../server/services/semanticGoalAcceptance.js'
import { evaluateTaskAcceptance } from '../server/services/jobTaskAcceptance.js'
import { buildIncompleteTaskPresentation } from '../src/pages/ChatSplit/chatMessages/messageRow/incompleteTaskPresentation.js'
import { translations } from '../src/i18n/translations.js'

const tZh = (key, vars = {}) => {
  const [domain, prop] = String(key).split('.')
  let text = translations?.zh?.[domain]?.[prop] || key
  for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v))
  return text
}

test('Chinese coding prompts mentioning 文档 or 表格 do not trigger isArtifactOnlyRequest', () => {
  assert.equal(isArtifactOnlyRequest('修复这个项目的表格组件排序 bug'), false)
  assert.equal(isArtifactOnlyRequest('重构接口并补充项目文档'), false)
  assert.equal(isArtifactOnlyRequest('完善星盘项目的开发文档和计算逻辑'), false)
  assert.equal(isArtifactOnlyRequest('帮我生成一份季度分析文档'), true)
  assert.equal(isArtifactOnlyRequest('创建一个销售统计表格'), true)
})

test('apply_patch Move to splits old path into deletion target and new path into mutation target', () => {
  const call = { name: 'apply_patch', args: { patch: '*** Begin Patch\n*** Update File: src/old.js\n*** Move to: src/new.js\n@@\n-a\n+b\n*** End Patch' } }
  const result = {
    ok: true,
    changedPaths: ['src/old.js', 'src/new.js'],
    changes: [{ op: 'update', path: 'src/old.js', movedTo: 'src/new.js' }],
  }
  const deletions = extractPatchDeletionTargets(call, result)
  const mutations = extractMutationTargets(call, result)
  assert.deepEqual([...deletions], ['src/old.js'])
  assert.deepEqual([...mutations], ['src/new.js'])
})

test('monorepo verification commands and vitest run are recognized without mutating debt', () => {
  for (const cmd of [
    'pnpm --filter web test',
    'pnpm -F @app/ui run lint',
    'npm -w packages/core test',
    'npm --workspaces run build',
    'yarn workspace web typecheck',
    'turbo run test',
    'nx run web:test',
    'nx test web',
    'vitest run',
  ]) {
    const descriptors = commandCheckDescriptors(cmd)
    assert.equal(descriptors.length, 1, cmd)
  }
  assert.equal(commandCheckDescriptors('vitest run')[0].coverage, 'cwd')
  assert.equal(commandCheckDescriptors('turbo run test')[0].coverage, 'cwd')
  assert.equal(commandCheckDescriptors('pnpm --filter web test')[0].coverage, 'targeted')
  assert.equal(commandCheckDescriptors('cd packages && cd api && npm test')[0].cwdSuffix, 'packages/api')
})

test('an unrelated successful read cannot verify unknown shell writes or deletions', async t => {
  const projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-unrelated-read-'))
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }))
  const messages = [
    { role: 'assistant', tool_calls: [{ id: 'w', function: { name: 'bash_exec', arguments: '{"command":"node build.js"}' } }] },
    { role: 'tool', name: 'bash_exec', tool_call_id: 'w', content: '{"ok":true,"exitCode":0}' },
    { role: 'assistant', tool_calls: [{ id: 'r', function: { name: 'read_file', arguments: '{"path":"unrelated.txt"}' } }] },
    { role: 'tool', name: 'read_file', tool_call_id: 'r', content: '{"ok":true,"path":"unrelated.txt","content":"foo"}' },
  ]
  const check = await verifySingleMutationTargetOnDisk('<workspace>', { projectDirectory, messages })
  assert.equal(check.verified, false)
  const deletion = verifySingleDeletionTargetOnDisk('<workspace>', { projectDirectory, messages })
  assert.equal(deletion.verified, false)
})

test('lightMutationDiskVerifier supports git subdirectory and shell deletion in git repos', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-p22-git-'))
  try {
    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, windowsHide: true })
    fs.mkdirSync(path.join(repoDir, 'sub'), { recursive: true })
    const fileA = path.join(repoDir, 'sub', 'a.js')
    const fileB = path.join(repoDir, 'sub', 'delete-me.js')
    fs.writeFileSync(fileA, 'export const x = 1\n', 'utf8')
    fs.writeFileSync(fileB, 'export const y = 2\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true })

    const baseline = captureWorkspaceGitBaseline(path.join(repoDir, 'sub'))
    fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'not part of sub')
    fs.writeFileSync(fileA, 'export const x = 2\n', 'utf8')
    const mutCheck = await verifySingleMutationTargetOnDisk('<workspace>', {
      projectDirectory: path.join(repoDir, 'sub'),
      workspaceGitBaseline: baseline,
    })
    assert.equal(mutCheck.verified, true, mutCheck.reason)
    assert.deepEqual(mutCheck.verifiedPaths.map(file => path.resolve(file)), [path.resolve(fileA)])

    fs.unlinkSync(fileB)
    const delCheck = verifySingleDeletionTargetOnDisk('<workspace>', {
      projectDirectory: path.join(repoDir, 'sub'),
      workspaceGitBaseline: baseline,
    })
    assert.equal(delCheck.verified, true, delCheck.reason)
    for (let index = 0; index < 65; index++) fs.writeFileSync(path.join(repoDir, 'sub', index + '.txt'), 'extra')
    const overflow = await verifySingleMutationTargetOnDisk('<workspace>', {
      projectDirectory: path.join(repoDir, 'sub'), workspaceGitBaseline: baseline,
    })
    assert.equal(overflow.verified, false)
    assert.equal(overflow.reason, 'git_changes_exceed_limit')
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
  }
})

test('auditFinalAnswerClaims blocks false test-pass claims even when unrelated shell succeeded, and allows prose like 测试通过率', () => {
  const snapWithEcho = buildFinalAnswerEvidenceSnapshot({
    objective: 'Fix app.js and run tests',
    mutationExecutionObserved: true,
    toolEvidence: [
      { tool: 'edit_file', arguments: JSON.stringify({ path: 'src/app.js' }), succeeded: true, result: JSON.stringify({ ok: true, path: 'src/app.js' }) },
      { tool: 'bash_exec', arguments: JSON.stringify({ command: 'echo ok' }), succeeded: true, result: JSON.stringify({ ok: true }) },
    ],
  })
  const badTestClaim = auditFinalAnswerClaims('已修改 src/app.js，所有测试已通过。', snapWithEcho)
  assert.equal(badTestClaim.ok, false)
  assert.ok(badTestClaim.violations.some((v) => v.code === 'unverified_test_pass_claim'))

  const proseClaim = auditFinalAnswerClaims('已修改 src/app.js，目标是提升测试通过率。', snapWithEcho)
  assert.equal(proseClaim.ok, true, JSON.stringify(proseClaim.violations))

  const snapMixedChecks = buildFinalAnswerEvidenceSnapshot({
    objective: 'Fix app.js',
    mutationExecutionObserved: true,
    toolEvidence: [
      { tool: 'bash_exec', arguments: JSON.stringify({ command: 'npm test' }), succeeded: false, result: JSON.stringify({ ok: false }) },
      { tool: 'bash_exec', arguments: JSON.stringify({ command: 'eslint src/app.js' }), succeeded: true, result: JSON.stringify({ ok: true }) },
    ],
  })
  const contradicted = auditFinalAnswerClaims('所有测试已通过。', snapMixedChecks)
  assert.equal(contradicted.ok, false)
  assert.equal(contradicted.hardContradiction, true)
})

test('incomplete error mapping covers final_answer_evidence_contradiction/model_not_loaded and preserves light failure cap 6', () => {
  const details = normalizeTaskVerificationDetails({
    version: 1,
    maxFailures: 6,
    consecutiveFailures: 6,
    checks: [{ status: 'failed', kind: 'test', cwd: '.', commandScope: 'npm test', code: 'TEST_FAILED', failures: 6 }],
  })
  assert.equal(details.maxFailures, 6)
  assert.equal(details.consecutiveFailures, 6)
  assert.equal(details.checks[0].failures, 6)

  const pres = buildIncompleteTaskPresentation({
    meta: { serverFailure: { incompleteReason: 'final_answer_evidence_contradiction', missingRequirements: ['grounded_verification_evidence'] } },
  }, tZh)
  assert.match(pres.reason, /矛盾/)
  assert.doesNotMatch(pres.reason, /FINAL_ANSWER_EVIDENCE_CONTRADICTION/)
  assert.ok(pres.missing.every((m) => !m.includes('GROUNDED_VERIFICATION_EVIDENCE')))
})

test('semantic acceptance handles CJK filenames, tight path matching, preserve constraints, and single-model gating', () => {
  const reqs = extractObjectiveRequirements('更新 星盘计算.js，不要修改 宫位常量.js，并确保单元测试通过。')
  assert.ok(reqs.some((r) => r.kind === 'deliverable' && r.fileTargets.includes('星盘计算.js')))
  assert.ok(reqs.some((r) => r.kind === 'preserve' && r.fileTargets.includes('宫位常量.js')))
  assert.ok(reqs.some((r) => r.kind === 'test_check'))

  const violated = verifyRequirementEvidenceCoverage(reqs, {
    verifiedLocalFiles: ['src/星盘计算.js', 'src/宫位常量.js'],
    toolEvidence: [{ tool: 'run_test', arguments: '{}', succeeded: true, result: '{"ok":true}' }],
  })
  assert.ok(violated.coverage.some((c) => c.kind === 'preserve' && c.status === 'contradicted'))

  const acceptance = evaluateTaskAcceptance({
    job: { id: 'j1', sessionId: 's1', prompt: '更新 星盘计算.js，不要修改 宫位常量.js' },
    text: '<task_evaluation>{"verdict":"pass","summary":"done","issues":[],"evidence":["edited files"]}</task_evaluation>',
    verifiedLocalFiles: ['src/星盘计算.js', 'src/宫位常量.js'],
  })
  assert.equal(acceptance.verdict, 'fixable')
})
