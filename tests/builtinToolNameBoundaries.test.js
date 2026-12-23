import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { verifyStepEvidence } from '../server/services/goalPlanEvidence.js'
import { observeExistingEditPath } from '../server/adapters/existingFileEditScope.js'
import { createWorkspaceTargetGuard } from '../server/services/loop/guards.js'
import { auditFinalAnswerClaims } from '../server/services/loop/finalAnswerEvidenceReview.js'
import { DYNAMIC_EXECUTION_TOOL_NAMES, DYNAMIC_MUTATION_TOOL_NAMES, FILE_WRITE_TOOL_NAMES, PATCH_WRITE_TOOL_NAMES } from '../server/services/loop/heuristics/constants.js'
import { isLocalMutationCall, isMutationExecutionCall } from '../server/services/loop/heuristics/mutationClassification.js'
import { executeServerTool } from '../server/services/toolLoopHeuristics.js'
import { validateToolCall } from '../server/utils/toolCallArguments.js'
import { buildRuntimeCapabilityBlock } from '../server/services/runtimeCapabilities.js'
import { verifyRequirementEvidenceCoverage } from '../server/services/semanticGoalAcceptance.js'
import { getBuiltinSpec, getDynamicTool, getToolMetadata, listBuiltinSpecs, registerDynamicTool } from '../server/services/toolRegistry.js'
import { projectToolSpecsForRuntimePolicy } from '../server/services/turnToolSpecs.js'

const ABSENT_BUILTINS = ['multi_edit', 'copy_file', 'move_file']
const outputPath = '/workspace/report.md'

function goalFileEvidence(name) {
  return verifyStepEvidence({
    sessionId: 'session', evidence: { turnId: 'turn', toolCallId: 'call' },
    acceptance: [{ kind: 'file', path: outputPath }],
    events: [{ type: 'tool.completed', turnId: 'turn', sessionId: 'session',
      payload: { name, toolCallId: 'call', result: { ok: true, changedPaths: [outputPath] } } }],
  })
}

for (const name of ABSENT_BUILTINS) {
  test(`${name} is rejected at dispatch and cannot serve as a built-in file mutation receipt`, async () => {
    const call = { name, args: {} }
    assert.equal(getBuiltinSpec(name), null)
    assert.equal(getToolMetadata(name).origin, 'unknown')
    assert.equal(validateToolCall(call, listBuiltinSpecs())?.code, 'unknown_tool')
    assert.deepEqual(await executeServerTool(call), { ok: false, error: `unknown tool: ${name}` })
    assert.equal(goalFileEvidence(name).code, 'GOAL_EVIDENCE_ACCEPTANCE_UNSATISFIED')
    assert.equal(isLocalMutationCall(call), false)
  })
}

test('active built-in file mutation and discovery roles refer to registered tools', () => {
  for (const role of [DYNAMIC_EXECUTION_TOOL_NAMES, DYNAMIC_MUTATION_TOOL_NAMES, PATCH_WRITE_TOOL_NAMES]) {
    for (const name of role) assert.ok(getBuiltinSpec(name), `${name} is absent from the built-in catalog`)
  }
  assert.ok(FILE_WRITE_TOOL_NAMES.has('patch_file'))
  assert.equal(getToolMetadata('patch_file').riskClass, 'write_local')
  assert.equal(goalFileEvidence('patch_file').verified, true)
})

test('an exact-name plugin is not treated as an old local editor', async (t) => {
  const name = 'multi_edit'
  const dispose = registerDynamicTool({ name, origin: 'plugin', metadata: { category: 'read' },
    exec: async () => ({ ok: true, source: 'plugin' }),
    spec: { type: 'function', function: { name, parameters: { type: 'object', properties: {} } } } })
  t.after(dispose)
  const { spec } = getDynamicTool(name)
  assert.equal(getBuiltinSpec(name), null)
  assert.equal(getToolMetadata(name).isReadOnly, true)
  assert.deepEqual(await executeServerTool({ name, args: {} }), { ok: true, source: 'plugin' })
  assert.deepEqual(projectToolSpecsForRuntimePolicy([spec, getBuiltinSpec('patch_file')], { fileAccessStatus: {} }), [spec])
  const guard = createWorkspaceTargetGuard({ enabled: true, exactTargetPaths: [outputPath] })
  assert.equal(guard.validate(name, { path: '/different' }), null)
  assert.equal(guard.validate('patch_file', { path: '/different' })?.code, 'workspace_target_mismatch')
  assert.equal(isLocalMutationCall({ name }), false)
  assert.equal(isMutationExecutionCall({ name }), false)
  assert.equal(goalFileEvidence(name).verified, false)
  assert.doesNotMatch(buildRuntimeCapabilityBlock({ toolSpecs: [spec] }), /- File changes:/u)
})

test('an explicit existing-file scope rejects protected, missing and non-edit targets before dispatch', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-bounded-edits-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(path.join(root, 'src'))
  const source = path.join(root, 'src', 'main.js')
  await fs.writeFile(source, 'original\n')
  await fs.writeFile(path.join(root, 'package.json'), '{}\n')
  await fs.link(source, path.join(root, 'src', 'linked.js'))
  const guard = createWorkspaceTargetGuard({ observeExistingEditPath, editExistingPaths: ['src/main.js', 'src/missing.js'],
    getExecutionScope: () => ({ projectDirectory: root }) })
  assert.equal(guard.validate('read_file', { path: 'package.json' }), null)
  for (const [name, rawPath] of [['edit_file', 'package.json'], ['edit_file', 'src/missing.js'],
    ['edit_file', 'src/main.js'], ['write_file', 'src/main.js'], ['bash_exec', 'src/main.js']]) {
    const result = guard.validate(name, { path: rawPath })
    assert.equal(result?.executed, false, `${name}:${rawPath}`)
    assert.equal(result?.policyDenied, true)
  }
  await fs.unlink(path.join(root, 'src', 'linked.js'))
  assert.equal(guard.validate('edit_file', { path: 'src/main.js' }), null)
  assert.equal(guard.validate('edit_file', { path: source }), null)
  assert.equal(await fs.readFile(source, 'utf8'), 'original\n')
})

test('final answer and semantic reviews do not promote unknown names to file receipts', () => {
  const toolEvidence = (tool) => [{ tool, succeeded: true, result: JSON.stringify({ path: outputPath }) }]
  const claim = 'I updated report.md.'
  assert.equal(auditFinalAnswerClaims(claim, { toolEvidence: toolEvidence('multi_edit') }).hardContradiction, true)
  assert.equal(auditFinalAnswerClaims(claim, { toolEvidence: toolEvidence('patch_file') }).ok, true)
  const requirements = [{ id: 'R1', kind: 'deliverable', fileTargets: ['report.md'] }]
  const status = (tool) => verifyRequirementEvidenceCoverage(requirements, { toolEvidence: toolEvidence(tool) }).coverage[0].status
  for (const name of ['multi_edit', 'patch_file_backup', 'create_unregistered_output']) {
    assert.equal(status(name), 'contradicted', name)
  }
  assert.equal(status('patch_file'), 'verified')
})
