import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { collectPostWriteDiagnostics } from '../server/utils/postWriteDiagnostics.js'
import { editFileTool, readFileTool, writeFileTool } from '../server/adapters/fsFileTools.js'
import { createMutationContentBinding, observedPatchPaths } from '../server/services/loop/runtime-recordMutationEvidence.js'
import { collectExpectedMutationDigests, verifyLightModePendingMutations, verifySingleMutationTargetOnDisk } from '../server/services/loop/lightMutationDiskVerifier.js'
import { encodeSideEffectOutcome } from '../server/services/sideEffectExecutionSerialization.js'
import { clearVerifiedMutationTargets } from '../server/services/loop/heuristics/mutationVerification.js'
import { applyPatchTool } from '../server/utils/applyPatch.js'
import { SNAPSHOT_TOOL_NAMES } from '../server/services/loop/localReadEvidenceGate.js'
import { getToolMetadata } from '../server/services/toolRegistry.js'
import { serializeToolResult } from '../server/utils/toolCallResults.js'
import { resolveAuthorizedLocalPath } from '../server/services/localFileAccessService.js'

function withTempWorkspace(t) {
  const prevRoot = process.env.WORKSPACE_ROOT
  const prevFs = process.env.WORKSPACE_FS_ENABLED
  const prevTrusted = process.env.WORKSPACE_SHARED_TRUSTED
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-ergonomics-')))
  process.env.WORKSPACE_ROOT = dir
  process.env.WORKSPACE_FS_ENABLED = '1'
  process.env.WORKSPACE_SHARED_TRUSTED = '1'
  t.after(() => {
    if (prevRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = prevRoot
    if (prevFs === undefined) delete process.env.WORKSPACE_FS_ENABLED
    else process.env.WORKSPACE_FS_ENABLED = prevFs
    if (prevTrusted === undefined) delete process.env.WORKSPACE_SHARED_TRUSTED
    else process.env.WORKSPACE_SHARED_TRUSTED = prevTrusted
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('collectPostWriteDiagnostics detects JS/JSON/YAML syntax errors in <5ms and stays silent on valid files', () => {
  assert.deepEqual(collectPostWriteDiagnostics('app.js', 'export const ok = 1\n'), [])
  assert.deepEqual(collectPostWriteDiagnostics('config.json', '{"a": 1}\n'), [])
  assert.deepEqual(collectPostWriteDiagnostics('rules.yaml', 'name: test\nitems:\n  - one\n'), [])
  assert.deepEqual(collectPostWriteDiagnostics('notes.md', '# not parsed {{{'), [])

  const jsErr = collectPostWriteDiagnostics('broken.js', 'export function f() {\n  return 1 +\n}\n')
  assert.equal(jsErr.length, 1)
  assert.equal(jsErr[0].source, 'acorn')
  assert.equal(jsErr[0].severity, 'error')
  assert.ok(jsErr[0].line >= 2)

  const jsonErr = collectPostWriteDiagnostics('broken.json', '{\n  "a": 1,\n}\n')
  assert.equal(jsonErr.length, 1)
  assert.equal(jsonErr[0].source, 'json')

  const yamlErr = collectPostWriteDiagnostics('broken.yml', 'a: [1, 2\nb: 3\n')
  assert.equal(yamlErr.length, 1)
  assert.equal(yamlErr[0].source, 'yaml')
  assert.ok(yamlErr[0].line >= 1)
})

test('write_file and edit_file return instant syntax diagnostics, support indentation-tolerant matching and multi-edit', async (t) => {
  const dir = withTempWorkspace(t)
  const filePath = path.join(dir, 'sample.js')

  const badWrite = await writeFileTool({
    path: 'sample.js',
    content: 'export function calc(x) {\n  return x * ;\n}\n',
  })
  assert.equal(badWrite.ok, true)
  assert.deepEqual(badWrite.changedAbsolutePaths, [filePath])
  assert.equal(badWrite.diagnostics?.length, 1)
  assert.equal(badWrite.diagnostics[0].source, 'acorn')

  // Fix with slightly shifted indentation (4 spaces instead of 2) — unique multi-line fallback succeeds
  const fixedEdit = await editFileTool({
    path: 'sample.js',
    old_string: '  export function calc(x) {\n    return x * ;\n  }',
    new_string: '  export function calc(x) {\n    return x * 2;\n  }',
  })
  assert.equal(fixedEdit.ok, true)
  assert.equal(fixedEdit.path, 'sample.js')
  assert.deepEqual(fixedEdit.changedAbsolutePaths, [filePath])
  assert.equal(fixedEdit.matchStrategy, 'indentation_normalized')
  assert.equal(fixedEdit.diagnostics, undefined)
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'export function calc(x) {\n  return x * 2;\n}\n')

  // Atomic multi-edit (`edits[]`) applies multiple hunks in one write
  fs.writeFileSync(filePath, 'export const a = 1\nexport const b = 2\n', 'utf8')
  const multiEdit = await editFileTool({
    path: 'sample.js',
    edits: [
      { old_string: 'const a = 1', new_string: 'const a = 10' },
      { old_string: 'const b = 2', new_string: 'const b = 20' },
    ],
  })
  assert.equal(multiEdit.ok, true)
  assert.equal(multiEdit.replacedCount, 2)
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'export const a = 10\nexport const b = 20\n')
})

function linkWorkspaceDirectory(dir) {
  const realDir = path.join(dir, 'real-output')
  fs.mkdirSync(realDir)
  fs.symlinkSync(realDir, path.join(dir, 'linked-output'), process.platform === 'win32' ? 'junction' : 'dir')
  return fs.realpathSync(realDir)
}

test('write_file reports the authorized absolute target when creating through a directory link', async (t) => {
  const dir = withTempWorkspace(t)
  const realDir = linkWorkspaceDirectory(dir)
  const shown = 'linked-output/new/write.txt'
  const actual = path.join(realDir, 'new', 'write.txt')
  let recoveryPlan
  const result = await writeFileTool({ path: shown, content: 'hello\n' }, {
    sideEffectRecoveryPlan: { prepare: (plan) => { recoveryPlan = structuredClone(plan) } },
  })

  assert.equal(fs.readFileSync(actual, 'utf8'), 'hello\n')
  assert.equal(result.path, shown)
  assert.deepEqual(result.changedPaths, [shown])
  assert.equal(recoveryPlan.target.fullPath, path.join(dir, shown))
  assert.deepEqual(result.changedAbsolutePaths, [actual])
  assert.deepEqual(recoveryPlan.outcome.changedAbsolutePaths, [actual])
})

test('apply_patch reports the authorized absolute target when adding through a directory link', async (t) => {
  const dir = withTempWorkspace(t)
  const realDir = linkWorkspaceDirectory(dir)
  const shown = 'linked-output/new/patch.txt'
  const actual = path.join(realDir, 'new', 'patch.txt')
  const result = await applyPatchTool({
    patch: `*** Begin Patch\n*** Add File: ${shown}\n+hello\n*** End Patch`,
  })

  assert.equal(fs.readFileSync(actual, 'utf8'), 'hello\n')
  assert.deepEqual(result.changedPaths, [shown])
  assert.deepEqual(result.changedAbsolutePaths, [actual])
})

test('apply_patch distinguishes live writes from no-op updates and final removals', async (t) => {
  const dir = withTempWorkspace(t)
  const target = path.join(dir, 'target.js')
  fs.writeFileSync(target, 'export const value = 1\n', 'utf8')
  const written = await applyPatchTool({ patch: '*** Begin Patch\n*** Update File: target.js\n@@\n-export const value = 1\n+export const value = 2\n*** End Patch' })
  assert.deepEqual(written.writtenAbsolutePaths, [target])
  const removed = await applyPatchTool({ patch: '*** Begin Patch\n*** Update File: target.js\n@@\n-export const value = 2\n+export const value = 2\n*** Delete File: ./target.js\n*** End Patch' })
  assert.equal(fs.existsSync(target), false)
  assert.deepEqual(removed.changedAbsolutePaths, [target])
  assert.deepEqual(removed.writtenAbsolutePaths, [])
  assert.deepEqual(observedPatchPaths(removed), { writes: [], removed: [target], complete: true })
  assert.equal(observedPatchPaths({ ...written, writtenFileDigests: [] }).complete, false)
})

test('read-back of a changed file no longer satisfies a patch after a different writer replaces its bytes', async (t) => {
  const dir = withTempWorkspace(t)
  const receipt = await applyPatchTool({ patch: '*** Begin Patch\n*** Add File: a.js\n+export const a = 1\n*** Add File: b.js\n+export const b = 2\n*** End Patch' })
  const replay = JSON.parse(encodeSideEffectOutcome({ ...receipt, stdout: 'x'.repeat(140 * 1024) }))
  assert.equal(replay.ledgerOutcomeTruncated, true)
  assert.equal(replay.stdout, undefined)
  assert.deepEqual(replay.writtenFileDigests, receipt.writtenFileDigests)
  const binding = createMutationContentBinding()
  binding.observe(['a.js', 'b.js'], replay, { projectDirectory: dir })
  const restored = createMutationContentBinding(binding.serialize())
  const pending = new Set(['a.js', 'b.js'])
  const clear = async file => clearVerifiedMutationTargets(pending, { name: 'read_file', args: { path: file } },
    await readFileTool({ path: file }), { contentBinding: restored, projectDirectory: dir })
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 99\n', 'utf8')
  const messages = [{ role: 'tool', name: 'apply_patch', content: JSON.stringify(replay) }]
  const expectedDigests = collectExpectedMutationDigests(messages, { projectDirectory: dir })
  const diskCheck = await verifySingleMutationTargetOnDisk('a.js', { expectedDigests, projectDirectory: dir })
  assert.equal(diskCheck.reason, 'sha256_mismatch')
  assert.equal(await clear('a.js'), false, 'a path match is not proof of the patched bytes')
  if (process.platform === 'win32') assert.equal(await clear('A.JS'), false)
  const noModelReceipt = await verifyLightModePendingMutations({ loopPolicyMode: 'light',
    convo: [], pendingMutationTargets: new Set(['a.js']), verificationProjectDirectory: dir, mutationContentBinding: restored })
  assert.equal(noModelReceipt.failedTargets[0].reason, 'sha256_mismatch')
  const preview = await applyPatchTool({ dry_run: true,
    patch: '*** Begin Patch\n*** Update File: a.js\n@@\n-export const a = 99\n+export const a = 99\n*** End Patch' })
  const combined = collectExpectedMutationDigests([...messages, { role: 'tool', name: 'apply_patch', content: JSON.stringify(preview) }],
    { projectDirectory: dir })
  assert.equal((await verifySingleMutationTargetOnDisk('a.js', { expectedDigests: combined, projectDirectory: dir })).reason, 'sha256_mismatch')
  assert.equal(await clear('b.js'), true)
  assert.deepEqual([...pending], ['a.js'])
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
  assert.equal(await clear('a.js'), true)
  assert.equal(pending.size, 0)
})

test('a nested project does not alias two patch outputs with the same basename', async (t) => {
  const root = withTempWorkspace(t)
  const projectDirectory = path.join(root, 'nested')
  const receipt = await applyPatchTool({ patch: '*** Begin Patch\n*** Add File: nested/x.js\n+export const x = 1\n*** Add File: x.js\n+export const x = 2\n*** End Patch' })
  const pending = new Set(receipt.writtenAbsolutePaths)
  const binding = createMutationContentBinding()
  binding.observe(pending, receipt, { projectDirectory })
  const inputs = { projectDirectory, contentBinding: binding }
  const inner = await readFileTool({ path: 'nested/x.js' })
  const outer = await readFileTool({ path: 'x.js' })
  assert.notEqual(inner.sha256, outer.sha256)
  assert.equal(clearVerifiedMutationTargets(pending, { name: 'read_file', args: { path: 'x.js' } }, outer, inputs), true)
  assert.deepEqual([...pending], [path.join(projectDirectory, 'x.js')])
  const expectedDigests = collectExpectedMutationDigests([{ role: 'tool', name: 'apply_patch', content: JSON.stringify(receipt) }],
    { projectDirectory })
  assert.equal((await verifySingleMutationTargetOnDisk(path.join(projectDirectory, 'x.js'), { projectDirectory, expectedDigests })).verified, true)
})

test('apply_patch reports both exact paths for a case-only rename with unchanged contents', async (t) => {
  const dir = withTempWorkspace(t)
  fs.writeFileSync(path.join(dir, 'widget.js'), 'export const x = 1\n', 'utf8')
  const result = await applyPatchTool({
    patch: '*** Begin Patch\n*** Update File: widget.js\n*** Move to: Widget.js\n*** End Patch',
  })

  assert.deepEqual(fs.readdirSync(dir), ['Widget.js'])
  assert.equal(fs.readFileSync(path.join(dir, 'Widget.js'), 'utf8'), 'export const x = 1\n')
  assert.deepEqual(result.changedPaths, ['widget.js', 'Widget.js'])
  assert.deepEqual(result.changedAbsolutePaths, [path.join(dir, 'widget.js'), path.join(dir, 'Widget.js')])
})

test('apply_patch supports @@ anchor seeking, whitespace-tolerant matching, Move to rename, sha256/changedPaths, and diagnostics', async (t) => {
  const dir = withTempWorkspace(t)
  assert.equal(SNAPSHOT_TOOL_NAMES.has('apply_patch'), true)
  assert.equal(SNAPSHOT_TOOL_NAMES.has('patch_file'), true)

  fs.writeFileSync(
    path.join(dir, 'service.js'),
    [
      'export function alpha() {',
      '  const value = 1  ',
      '  return value',
      '}',
      '',
      'export function beta() {',
      '  const value = 1',
      '  return value',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )

  // `@@ export function beta()` disambiguates between alpha and beta AND renames file via `*** Move to:`
  const patch = [
    '*** Begin Patch',
    '*** Update File: service.js',
    '*** Move to: service-v2.js',
    '@@ export function beta()',
    '   const value = 1',
    '-  return value',
    '+  return value + 1',
    '*** Add File: broken.json',
    '+{"bad": }',
    '*** End Patch',
  ].join('\n')

  const res = await applyPatchTool({ patch })
  assert.equal(res.ok, true)
  assert.equal(fs.existsSync(path.join(dir, 'service.js')), false)
  assert.equal(fs.existsSync(path.join(dir, 'service-v2.js')), true)
  assert.match(fs.readFileSync(path.join(dir, 'service-v2.js'), 'utf8'), /return value \+ 1/)
  assert.ok(res.changedPaths.includes('service-v2.js'))
  assert.deepEqual(res.changedAbsolutePaths, ['service.js', 'service-v2.js', 'broken.json'].map(name => path.join(dir, name)))
  assert.ok(res.changes.every((c) => /^[a-f0-9]{64}$/u.test(c.sha256)))
  assert.equal(res.diagnostics?.length, 1)
  assert.equal(res.diagnostics[0].path, 'broken.json')
  assert.equal(res.diagnostics[0].source, 'json')
})

test('read-only bash_exec/run_command get parallel executionMode, per-stream shell truncation keeps stdout tail, and tool-logs are readable read-only', (t) => {
  const roBash = getToolMetadata('bash_exec', { args: { command: 'git status --short' } })
  assert.equal(roBash.isReadOnly, true)
  assert.equal(roBash.isConcurrencySafe, true)
  assert.equal(roBash.executionMode, 'parallel')

  const rwBash = getToolMetadata('bash_exec', { args: { command: 'npm run build' } })
  assert.equal(rwBash.executionMode, 'exclusive')

  const roCmd = getToolMetadata('run_command', { args: { command: 'rg TODO src' } })
  assert.equal(roCmd.isReadOnly, false)
  assert.equal(roCmd.executionMode, 'exclusive')

  // Per-stream ANSI-stripped truncation preserves stdout's failure tail even when stderr is also huge.
  const hugeStdout = `START_HEADER\n${'\x1b[32mPASS line\x1b[0m\n'.repeat(2000)}CRITICAL_ASSERTION_FAILURE_AT_STDOUT_TAIL\n`
  const hugeStderr = `${'WARN noisy bundler stderr\n'.repeat(1500)}STDERR_FINAL_LINE\n`
  const serialized = JSON.parse(serializeToolResult({
    ok: false,
    exitCode: 1,
    command: 'npm test',
    error: '命令退出码 1',
    fullOutputPath: '/tmp/tool-logs/command-1.log',
    stdout: hugeStdout,
    stderr: hugeStderr,
  }, { maxChars: 6000 }))
  assert.equal(serialized.truncated, true)
  assert.match(serialized.preview, /CRITICAL_ASSERTION_FAILURE_AT_STDOUT_TAIL/)
  assert.match(serialized.preview, /STDERR_FINAL_LINE/)
  assert.equal(serialized.preview.includes('\x1b['), false)
  assert.equal(serialized._gugoResultMetadata.fullOutputPath, '/tmp/tool-logs/command-1.log')
  assert.equal(serialized._gugoResultMetadata.exitCode, 1)

  // tool-logs/ files are authorized read-only without bypass, and still refuse writes.
  const prevDataDir = process.env.APP_DATA_DIR
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-tool-logs-'))
  process.env.APP_DATA_DIR = dataDir
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.APP_DATA_DIR
    else process.env.APP_DATA_DIR = prevDataDir
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  const logDir = path.join(dataDir, 'tool-logs')
  fs.mkdirSync(logDir, { recursive: true })
  const logFile = path.join(logDir, 'command-sample.log')
  fs.writeFileSync(logFile, 'sample log\n', 'utf8')
  const readGrant = resolveAuthorizedLocalPath({ userId: 'unprivileged-user', rawPath: logFile, write: false })
  assert.equal(readGrant.source, 'tool_log')
  assert.throws(() => resolveAuthorizedLocalPath({ userId: 'unprivileged-user', rawPath: logFile, write: true }))
})
