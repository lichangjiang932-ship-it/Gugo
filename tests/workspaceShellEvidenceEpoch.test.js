import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PROJECT_SCOPE_TARGET } from '../server/services/loop/heuristics/constants.js'
import { verifySingleMutationTargetOnDisk } from '../server/services/loop/lightMutationDiskVerifier.js'
import { captureWorkspaceFsBaseline } from '../server/services/loop/workspaceFsBaseline.js'

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-shell-evidence-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const output = path.join(root, 'pelican-bicycle.html')
  fs.writeFileSync(output, '<!doctype html><p>Existing output</p>')
  return { root, output }
}

function shellCall(id, root, command, expectedOutputs = []) {
  const args = { command, cwd: root, expected_outputs: expectedOutputs }
  return { role: 'assistant', tool_calls: [{ id, function: { name: 'bash_exec', arguments: JSON.stringify(args) } }] }
}

function shellResult(id, root, result) {
  return { role: 'tool', tool_call_id: id, name: 'bash_exec', content: JSON.stringify({
    ok: true, exitCode: 0, executionCwd: root, ...result,
  }) }
}

function typedReport(root, output) {
  const relative = path.basename(output)
  return [
    shellCall('creator', root, 'node create.js', [relative]),
    shellResult('creator', root, {
      changedPaths: [relative],
      verifiedOutputs: [{ path: relative, absolutePath: output, status: 'created', type: 'file' }],
    }),
  ]
}

function unknownAudit(root) {
  return [
    shellCall('audit', root, 'set SKIP_RENDER=1&& node _node_verify.js'),
    shellResult('audit', root, { stdout: '24/24 checks passed' }),
  ]
}

async function verify(root, messages, options = {}) {
  return verifySingleMutationTargetOnDisk(PROJECT_SCOPE_TARGET, {
    projectDirectory: root, requireDiskCheckOnNonGit: true, messages, ...options,
  })
}

test('a declared preexisting output without executor write evidence does not verify workspace scope', async (t) => {
  const { root, output } = workspace(t)
  const result = await verify(root, [
    shellCall('declaration', root, 'node create.js', [path.basename(output)]),
    shellResult('declaration', root, { changedPaths: [], verifiedOutputs: [] }),
  ])
  assert.equal(result.verified, false)
})

test('an unpaired declaration or a real output receipt from another command cannot settle an unknown script', async (t) => {
  const { root, output } = workspace(t)
  const shellProof = typedReport(root, output)
  const audit = unknownAudit(root)
  for (const messages of [
    [...shellProof, ...audit],
    [...audit, ...shellProof],
    [...audit, shellCall('never-executed', root, 'node create.js', [path.basename(output)])],
    [shellProof[1]],
  ]) {
    assert.equal((await verify(root, messages)).verified, false)
  }
})

test('a paired, successful same-root executor output remains usable as a narrow disk readback', async (t) => {
  const { root, output } = workspace(t)
  const result = await verify(root, typedReport(root, output))
  assert.equal(result.verified, true)
  assert.equal(result.reason, 'shell_outputs_verified_on_disk')
  assert.deepEqual(result.verifiedPaths, [fs.realpathSync(output)])
})

test('foreign outputs and a failed potentially-writing process cannot turn older evidence into a pass', async (t) => {
  const { root, output } = workspace(t)
  const foreign = workspace(t)
  assert.equal((await verify(root, typedReport(root, foreign.output))).verified, false)
  const failed = [
    shellCall('failed', root, 'node _verify-browser.js'),
    shellResult('failed', root, { ok: false, exitCode: 2147483651 }),
  ]
  assert.equal((await verify(root, [...typedReport(root, output), ...failed])).verified, false)
})

test('real bounded workspace inventory can still verify writes of an unattributed command', async (t) => {
  const { root } = workspace(t)
  const baseline = captureWorkspaceFsBaseline(root)
  const realOutput = path.join(root, 'real-change.txt')
  fs.writeFileSync(realOutput, 'Observed new file')
  const result = await verify(root, unknownAudit(root), { workspaceFsBaseline: baseline })
  assert.equal(result.verified, true)
  assert.equal(result.reason, 'non_git_fs_baseline_verified')
  assert.deepEqual(result.verifiedPaths, [realOutput])
})
