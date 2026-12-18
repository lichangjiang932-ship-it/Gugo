import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import test from 'node:test'
import { createUser, getDb } from '../server/db.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { appendTurnArtifact } from '../server/services/turnArtifactStore.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { trustedInternalLoopPrincipal } from '../server/services/loop/internalExecutionPrincipal.js'
import { resetManualRetryVerificationBudget } from '../server/services/turnFailedRetryPolicy.js'
import { captureMutationVerificationIntent, recordMutationVerificationRecoveryOutcome, restoreMutationVerificationRecovery, scheduleMutationVerificationRecovery, MAX_AUTOMATIC_VERIFICATION_CALLS } from '../server/services/loop/mutationVerificationRecovery.js'
import { createJobBudget } from '../server/utils/jobBudget.js'
import { createLoopEvents } from '../server/services/loop/events.js'
import { getDynamicTool, registerDynamicTool } from '../server/utils/toolSchemaDynamicRegistry.js'

const principal = trustedInternalLoopPrincipal()
const spec = (name) => SERVER_TOOL_SPECS.find((item) => item.function?.name === name)
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })

test('successive missing targets each get one focused retry, while a repeated completion with no change stops', async () => {
  for (const stall of [false, true]) {
    const prompt = 'Edit src/a.js, src/b.js and src/c.js. Verify each edit.'
    const paths = ['src/a.js', 'src/b.js', 'src/c.js']
    const calls = [], sent = []
    const f = fixture({
      job: { id: `multi-target-${stall}`, origin: 'chat', prompt, userPrompt: prompt },
      messages: [{ role: 'user', content: prompt }], toolSpecs: [spec('read_file'), spec('edit_file')], maxIters: 24,
      runModel: async ({ messages }) => {
        sent.push(messages)
        const next = paths.find(path => !calls.some(call => call.name === 'edit_file' && call.args.path === path))
        const known = calls.some(call => call.name === 'read_file' && call.args.path === next)
        if (!next || (stall && next === paths[1]) || (!known && next !== paths[0])) return { content: 'Done.', toolCalls: [] }
        return { toolCalls: [call(`edit-${sent.length}`, 'edit_file', { path: next, old_string: 'old', new_string: 'new' })] }
      },
      executeTool: async ({ name, args }) => {
        calls.push({ name, args })
        if (name === 'edit_file') return { ok: true, path: args.path, replacedCount: 1, changed: true, changedPaths: [args.path] }
        return { ok: true, path: args.path, content: calls.some(call => call.name === 'edit_file' && call.args.path === args.path) ? 'new' : 'old' }
      },
    })
    const result = await runToolsLoop(f.options)
    assert.deepEqual(calls.filter(call => call.name === 'edit_file').map(call => call.args.path), stall ? paths.slice(0, 1) : paths)
    assert.equal(calls.filter(call => call.name === 'read_file' && call.args.path === 'src/b.js' && call.args.limit === 80).length, 1)
    assert.ok(sent.length < 12)
    if (stall) assert.equal(result.reason, 'execution_evidence_missing')
    else assert.equal(result.incomplete, undefined, result.reason)
  }
})

for (const [prompt, targets] of [
  ['修改 a.js 并更新 b.js。', ['a.js', 'b.js']],
  ['Edit a.js, b.js, and c.js.', ['a.js', 'b.js', 'c.js']],
]) {
  test('a completion omitting the final requested edit stays incomplete for ' + prompt, async () => {
    let calls = 0
    const f = fixture({
      job: { id: 'multiple-edits', origin: 'chat', prompt, userPrompt: prompt },
      messages: [{ role: 'user', content: prompt }],
      runModel: async () => ++calls === 1
        ? { toolCalls: targets.slice(0, -1).map(path => call(path, 'write_file', { path, content: 'updated' })) }
        : { content: 'Done.', toolCalls: [] },
    })
    const result = await runToolsLoop(f.options)
    const contract = f.checkpoints.at(-1).completionGuards.requestedMutationContract
    assert.deepEqual(contract.required, targets)
    assert.deepEqual(contract.observed, targets.slice(0, -1))
    assert.equal(result.reason, 'execution_evidence_missing')
  })
}

function fixture({ targets = ['notes.txt'], maxIters = 8, ...overrides } = {}) {
  const executions = []
  const checkpoints = []
  let modelCalls = 0
  const prompt = 'Update the exact local files and verify the changed content.'
  const options = {
    approvalPrincipal: principal, approvalMode: 'bypass',
    job: { id: 'automatic-verification-job', userId: null, origin: 'chat', prompt, userPrompt: prompt },
    step: { id: 'automatic-verification-step', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    toolSpecs: [spec('write_file'), spec('read_file'), spec('list_directory')],
    intentMode: 'execute', maxIters, enableToolHooks: false,
    saveCheckpoint: async (state) => { checkpoints.push(structuredClone(state)); return true },
    runModel: async () => {
      modelCalls += 1
      return modelCalls === 1 ? { content: '', toolCalls: targets.map((path, index) => call(`write-${index}`, 'write_file', { path, content: 'updated' })) }
        : { content: 'Updated and verified.', toolCalls: [] }
    },
    executeTool: async ({ name, args }) => {
      executions.push({ name, args: structuredClone(args) })
      return { ok: true, path: args.path, content: 'updated', truncated: false }
    },
    ...overrides,
  }
  return { options, executions, checkpoints, modelCalls: () => modelCalls }
}

for (const maxIters of [1, 8]) {
  test(`canonical bypass loop automatically reads each helper/output before completion with maxIters=${maxIters}`, async () => {
    const f = fixture({ maxIters, targets: ['gen_report.py', 'notes.txt'] })
    const result = await runToolsLoop(f.options)
    assert.equal(result.incomplete, undefined, JSON.stringify(result))
    assert.deepEqual(f.executions.filter(({ name }) => name === 'read_file').map(({ args }) => args.path).sort(), ['gen_report.py', 'notes.txt'])
    assert.equal(f.executions.filter(({ name }) => name === 'write_file').length, 2)
    assert.ok(f.executions.every(({ name }) => ['write_file', 'read_file'].includes(name)), 'host recovery never runs a generation or verification script')
    const last = f.checkpoints.at(-1)
    assert.deepEqual(last.completionGuards.pendingMutationTargets, [])
    assert.equal(last.completionGuards.mutationVerificationRecovery.totalCalls, 2)
    assert.equal(last.completionGuards.mutationVerificationRecovery.completedCalls, 2)
    assert.equal(last.completionGuards.mutationVerificationRecovery.progressEvents, 2)
  })
}

test('an authorized git status resolves an unattributed generation command before exact PPT/helper readback', async context => {
  const root = process.env.YMA_TEST_DATA_ROOT
  const previous = process.env.WORKSPACE_ROOT
  process.env.WORKSPACE_ROOT = root
  context.after(() => { if (previous === undefined) delete process.env.WORKSPACE_ROOT; else process.env.WORKSPACE_ROOT = previous })
  const f = fixture({ toolSpecs: ['write_file','bash_exec','read_file','git_status'].map(spec), projectDirectory: root })
  let modelCalls = 0
  f.options.runModel = async () => ++modelCalls === 1
    ? { content: '', toolCalls: [call('helper', 'write_file', { path: 'make_ppt.py', content: 'updated' }), call('generate', 'bash_exec', { command: 'python make_ppt.py', cwd: root })] }
    : { content: 'The generated files were verified.', toolCalls: [] }
  f.options.executeTool = async ({ name, args }) => {
    f.executions.push({ name, args })
    if (name === 'git_status') return { ok: true, root, files: [{ path: 'slides.pptx' }, { path: 'make_ppt.py' }] }
    if (name === 'bash_exec') return { ok: true, code: 0, stdout: 'generated', cwd: root }
    return { ok: true, path: args.path, content: 'updated', truncated: false, ...(args.path?.endsWith('.pptx') ? { extractionStatus: 'text', formatValidated: true } : {}) }
  }
  const result = await runToolsLoop(f.options)
  assert.equal(result.incomplete, undefined, JSON.stringify(result))
  assert.equal(f.executions.filter(tool => tool.name === 'bash_exec').length, 1, 'verification never reruns generation')
  assert.equal(f.executions.filter(tool => tool.name === 'git_status').length, 1)
  assert.ok(f.executions.some(tool => tool.name === 'read_file' && tool.args.path.endsWith('slides.pptx')))
})

test('automatic Office readback retains a genuine format failure and stops with bounded attempts', async () => {
  const f = fixture({ targets: ['slides.pptx'] })
  const execute = f.options.executeTool
  f.options.executeTool = async (input) => {
    const result = await execute(input)
    return input.name === 'read_file' ? { ...result, extractionStatus: 'text', formatValidated: false, formatValidationCode: 'ARTIFACT_FORMAT_ACTIVE_CONTENT_FORBIDDEN' } : result
  }
  const result = await runToolsLoop(f.options)
  assert.equal(result.incomplete, true)
  assert.equal(result.reason, 'post_mutation_verification_missing')
  assert.equal(f.executions.filter(({ name }) => name === 'read_file').length, 1, 'a known invalid format is not repaired by repeating its unchanged read')
  assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingMutationTargets, ['slides.pptx'])
  assert.equal(f.checkpoints.at(-1).completionGuards.mutationVerificationRecovery.progressEvents, 0)
})

test('an earlier shell failure cannot starve a later same-project inventory and readback', async t => {
  const root = process.env.YMA_TEST_DATA_ROOT
  const previous = process.env.WORKSPACE_ROOT
  process.env.WORKSPACE_ROOT = root
  t.after(() => { if (previous === undefined) delete process.env.WORKSPACE_ROOT; else process.env.WORKSPACE_ROOT = previous })
  const f = fixture({ toolSpecs: ['bash_exec', 'read_file', 'git_status'].map(spec), maxIters: 12 })
  const commands = ['node probe.js', 'set SKIP_RENDER=1&& node _node_verify.js']
  let turn = 0
  f.options.runModel = async () => {
    const command = commands[turn++]
    return command
      ? { toolCalls: [call('cmd-' + turn, 'bash_exec', { command, cwd: root })] }
      : { content: 'The script reported 24/24 assertions passed. Browser verification was skipped.', toolCalls: [] }
  }
  f.options.executeTool = async ({ name, args }) => {
    f.executions.push({ name, args })
    if (name === 'git_status') return { ok: true, root, files: [{ status: '??', path: 'result.txt' }] }
    if (name === 'read_file') return { ok: true, path: args.path, content: 'checked', truncated: false }
    if (args.command === commands[0]) return { ok: false, code: 'tool_execution_failed', exitCode: 1, executionCwd: root }
    return { ok: true, exitCode: 0, executionCwd: root, stdout: 'PASS check\n'.repeat(24) + 'passed=24/24\n' }
  }
  const result = await runToolsLoop(f.options)
  assert.deepEqual(f.executions.map(item => item.name), ['bash_exec', 'bash_exec', 'git_status', 'read_file'])
  assert.equal(result.incomplete, undefined, result.reason)
})

test('compound cleanup inventories the parent once and still reads the surviving output', async t => {
  const root = process.env.YMA_TEST_DATA_ROOT
  const previous = process.env.WORKSPACE_ROOT
  process.env.WORKSPACE_ROOT = root
  t.after(() => { if (previous === undefined) delete process.env.WORKSPACE_ROOT; else process.env.WORKSPACE_ROOT = previous })
  const targets = ['output.txt', ...Array.from({ length: 13 }, (_, i) => '_resvg_' + i + '.js')]
  const f = fixture({ toolSpecs: ['write_file', 'bash_exec', 'list_directory', 'git_status', 'read_file'].map(spec), maxIters: 20 })
  let round = 0
  f.options.runModel = async () => {
    const batch = targets.slice(round * 3, (round + 1) * 3)
    round += 1
    if (batch.length) return { toolCalls: batch.map(path => call('write-' + path, 'write_file', { path, content: 'data' })) }
    if (round === 6) return { toolCalls: [call('cleanup', 'bash_exec', { command: 'del /q _resvg_*.js && dir /b', cwd: root })] }
    return { content: 'Output verified.', toolCalls: [] }
  }
  f.options.executeTool = async ({ name, args }) => {
    f.executions.push({ name, args })
    if (name === 'write_file') return { ok: true, path: args.path, changedPaths: [args.path] }
    if (name === 'bash_exec') return { ok: true, exitCode: 0, executionCwd: root }
    if (name === 'git_status') return { ok: true, root, files: [{ status: '??', path: 'output.txt' }] }
    if (name === 'list_directory') return { ok: true, path: root, entries: [{ name: 'output.txt' }], truncated: false }
    if (args.path.endsWith('output.txt')) return { ok: true, path: args.path, content: 'data', truncated: false }
    return { ok: false, code: 'PATH_NOT_FOUND' }
  }
  const result = await runToolsLoop(f.options)
  const reads = f.executions.filter(item => item.name === 'read_file')
  assert.deepEqual(reads.map(item => item.args.path.split('/').at(-1)), ['output.txt'])
  assert.equal(f.executions.filter(item => item.name === 'list_directory').length, 1)
  assert.equal(result.incomplete, undefined, result.reason)
})

test('continuation verifies surviving HTML after a Windows compound cleanup of debug copies and a prior helper', async t => {
  const root = process.env.YMA_TEST_DATA_ROOT
  const previous = process.env.WORKSPACE_ROOT
  process.env.WORKSPACE_ROOT = root
  t.after(() => { if (previous === undefined) delete process.env.WORKSPACE_ROOT; else process.env.WORKSPACE_ROOT = previous })
  const page = 'christmas-tree-3d.html'
  const helper = '_tree_check.js'
  const copies = ['_tree_debug.html', '_tree_still.html']
  const html = '<!DOCTYPE html><html><body><canvas></canvas></body></html>'
  const prompt = '继续'
  const history = [page, helper].flatMap(path => [
    { role: 'assistant', content: '', tool_calls: [call(path, 'write_file', { path, content: 'initial' })] },
    { role: 'tool', name: 'write_file', tool_call_id: path, content: JSON.stringify({ ok: true, path }) },
  ])
  const messages = [{ role: 'user', content: '画一个圣诞树3D粒子动态效果网站' }, ...history, { role: 'user', content: prompt }]
  const f = fixture({
    job: { id: 'tree-continuation', userId: null, origin: 'chat', userPrompt: prompt, prompt },
    messages, projectDirectory: root, maxIters: 16,
    toolSpecs: ['write_file', 'bash_exec', 'list_directory', 'git_status', 'read_file'].map(spec),
  })
  const command = 'cd /d "' + root + '" && node -e "const a=1; console.log(a)" && del /q _tree_debug.html _tree_still.html _tree_check.js 2>nul & dir /b *.html'
  let round = 0
  f.options.runModel = async () => {
    round += 1
    if (round === 1) return { toolCalls: [page, ...copies].map(path => call('write-' + path, 'write_file', { path, content: html })) }
    if (round === 2) return { toolCalls: [call('clean', 'bash_exec', { command })] }
    return { content: '已更新网页。', toolCalls: [] }
  }
  f.options.executeTool = async ({ name, args }) => {
    f.executions.push({ name, args })
    if (name === 'write_file') return { ok: true, path: args.path, changedPaths: [args.path] }
    if (name === 'bash_exec') return { ok: true, exitCode: 0, cwd: root, executionCwd: root }
    if (name === 'git_status') return { ok: true, root, files: [{ status: '??', path: page }] }
    if (name === 'list_directory') return { ok: true, path: root, entries: [{ name: page }], truncated: false }
    if (args.path.endsWith(page)) return { ok: true, path: args.path, content: html, truncated: false }
    return { ok: false, code: 'PATH_NOT_FOUND' }
  }
  const result = await runToolsLoop(f.options)
  const guards = f.checkpoints.at(-1).completionGuards
  assert.deepEqual(guards.pendingMutationTargets, [])
  assert.deepEqual(guards.localHtmlDeliveryTargets, [page])
  assert.equal(result.incomplete, undefined, result.reason)
  assert.equal(f.executions.filter(item => item.name === 'list_directory').length, 1)
  assert.ok(f.executions.some(item => item.name === 'read_file' && item.args.path.endsWith(page)))
  assert.ok(!f.executions.some(item => item.name === 'read_file' && !item.args.path.endsWith(page)))

  const completed = f.checkpoints.at(-1)
  await t.test('a new continuation checks the inherited root and only reads the surviving page', async () => {
    f.executions.length = 0
    const next = await runToolsLoop({
      ...f.options,
      messages: [...completed.messages, { role: 'user', content: '继续' }],
    })
    assert.equal(next.incomplete, undefined, next.reason)
    assert.deepEqual(f.executions.map(item => item.name).sort(), ['git_status', 'list_directory', 'read_file'])
  })

  await t.test('a legacy retry retires only removed optional artifacts owned by this turn', async () => {
    // A resumed run validates the surviving file on disk without a cached read.
    await writeFile(path.join(root, page), html, { flag: 'wx' })
    const userId = 'tree-qa-user'
    const sessionId = 'tree-qa-session'
    const turnId = f.options.job.id
    createUser({ id: userId, email: 'tree-qa@example.invalid' })
    upsertSession({ id: sessionId, userId, title: 'Tree QA' })
    const retry = resetManualRetryVerificationBudget(structuredClone(completed))
    delete retry.final
    const legacy = retry.completionGuards
    legacy.pendingMutationTargets = [helper, ...copies]
    legacy.pendingCleanupTargets = []
    legacy.localHtmlDeliveryTargets = [page, ...copies]
    retry.artifactIds = []
    legacy.artifactProvenance = []
    for (const [index, title] of [...copies, helper, ...copies, helper].entries()) {
      const id = 'local-tree-preview-' + index
      const type = title.split('.').at(-1)
      const filename = id + '.' + type
      appendTurnArtifact({ id, userId, sessionId, turnId, title, type, filename, url: '/api/artifacts/' + filename })
      retry.artifactIds.push(id)
      legacy.artifactProvenance.push({ artifactId: id, toolName: 'bash_exec', verified: false, artifactType: type })
    }
    const options = {
      ...f.options, job: { ...f.options.job, userId, sessionId },
      toolSpecs: [...f.options.toolSpecs, spec('set_deliverables')],
      loadCheckpoint: async () => ({ state: structuredClone(retry) }),
    }
    f.executions.length = 0
    const resumed = await runToolsLoop(options)
    assert.equal(resumed.incomplete, undefined, resumed.reason)
    assert.deepEqual(resumed.deliveryArtifactIds, [])
    assert.deepEqual(f.executions.map(item => item.name), ['list_directory'])
    assert.deepEqual(f.checkpoints.at(-1).completionGuards.localHtmlDeliveryTargets, [page])

    legacy.artifactProvenance[0].verified = true
    const mixed = await runToolsLoop(options)
    assert.equal(mixed.reason, 'deliverable_selection_missing')
  })
})

test('compacted retry verifies Node cleanup once and selects the single managed HTML over local previews', async t => {
  const root = process.env.YMA_TEST_DATA_ROOT
  const previous = process.env.WORKSPACE_ROOT
  process.env.WORKSPACE_ROOT = root
  t.after(() => { if (previous === undefined) delete process.env.WORKSPACE_ROOT; else process.env.WORKSPACE_ROOT = previous })
  const userId = 'compact-user', sessionId = 'compact-session', id = 'compact-retry'
  createUser({ id: userId, email: 'compact@example.invalid' })
  upsertSession({ id: sessionId, userId, title: 'Cleanup' })
  const prompt = '用svg画一个鹈鹕骑自行车的html网站'
  const scratch = ['_still_day.html', '_profile', '_probe.js']
  const command = `node -e "const fs=require('fs');for(const f of ['_still_day.html','_profile','_probe.js']){fs.rmSync(f,{recursive:true})}"`
  const receipt = { toolCallId: 'cleanup', name: 'bash_exec', args: { command }, result: { ok: true, exitCode: 0, cwd: root } }
  getDb().prepare(`INSERT INTO turn_events (id,user_id,session_id,turn_id,sequence,type,payload_json,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run('cleanup-event', userId, sessionId, id, 1, 'tool.completed', JSON.stringify(receipt), Date.now())
  const artifactIds = ['local-preview', 'managed-page']
  for (const artifactId of artifactIds) {
    const filename = artifactId + '.html'
    appendTurnArtifact({ id: artifactId, userId, sessionId, turnId: id, type: 'html',
      filename, title: filename, url: '/api/artifacts/' + filename })
  }
  const state = {
    messages: [{ role: 'system', content: 'Summary', meta: { compaction: true } }],
    iterations: 0, toolCalls: [], progress: { completedCallIds: ['cleanup'] }, artifactIds,
    completionGuards: {
      activeArtifactTools: ['create_html_app'], requiredArtifactTools: ['create_html_app'], artifactContractText: prompt,
      mutationExecutionObserved: true, executionEvidenceObserved: true, mutationVerificationVersion: 1,
      pendingMutationTargets: scratch, pendingDeletionTargets: [], pendingCleanupTargets: [],
      localHtmlDeliveryTargets: [scratch[0]],
      artifactProvenance: [
        { artifactId: artifactIds[0], toolName: 'bash_exec', verified: false },
        { artifactId: artifactIds[1], toolName: 'create_html_app', verified: true },
      ],
    },
  }
  const f = fixture({
    job: { id, userId, sessionId, origin: 'chat', prompt, userPrompt: prompt },
    messages: [{ role: 'user', content: prompt }], loadCheckpoint: async () => ({ state }),
    toolSpecs: ['read_file', 'list_directory', 'create_html_app', 'set_deliverables'].map(spec),
    runModel: async () => ({ content: '已生成网页。', toolCalls: [] }),
    executeTool: async ({ name }) => {
      f.executions.push(name)
      return { ok: true, path: root, truncated: false, entries: [{ name: '鹈鹕的昼夜骑行-·-SVG-单文件.html' }] }
    },
  })
  const result = await runToolsLoop(f.options)
  assert.equal(result.incomplete, undefined, result.reason)
  assert.deepEqual(f.executions, ['list_directory'])
  assert.deepEqual(result.deliveryArtifactIds, ['managed-page'])
  assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingMutationTargets, [])
  assert.ok(f.checkpoints.every(c => !c.completionGuards.deliverableSelectionRetries))
})

test('checking an existing webpage reads back the inspected source and skips deleted frames and older Git changes', async t => {
  const root = process.env.YMA_TEST_DATA_ROOT
  const previous = process.env.WORKSPACE_ROOT
  process.env.WORKSPACE_ROOT = root
  t.after(() => { if (previous === undefined) delete process.env.WORKSPACE_ROOT; else process.env.WORKSPACE_ROOT = previous })
  const page = path.join(root, 'pelican-bicycle.html')
  const frames = ['_pelican_noon.html', '_pelican_dusk.html', '_pelican_night.html', '_pelican_dawn.html']
  const old = ['.gitignore', '_render.js', '_preview.png', 'christmas-tree.html']
  const html = '<!doctype html><html><body>\n<svg></svg></body></html>'
  const sha256 = createHash('sha256').update(html).digest('hex')
  await writeFile(page, html)
  for (const name of old) await writeFile(path.join(root, name), 'prior work')
  await new Promise(resolve => setTimeout(resolve, 30))
  // An old checkpoint did not persist a pre-turn Git inventory.
  const turnStartedAt = Date.now()
  const prompt = '用svg画一个鹈鹕骑自行车的html网站'
  const rounds = [
    [call('read', 'read_file', { path: page, limit: 1 })],
    [call('frames', 'bash_exec', { command: 'node render.js', cwd: root, expected_outputs: frames })],
    [call('inspect', 'inspect_visual_artifact', { path: path.join(root, frames[0]) })],
    [call('clean', 'bash_exec', { command: 'cd /d "' + root + '" && del /q ' + frames.join(' ') + ' 2>nul & dir /b *.html' })],
    [call('listing', 'list_directory', { path: root })],
  ]
  const f = fixture({
    job: { id: 'existing-html-frames', origin: 'chat', prompt, userPrompt: prompt, turnStartedAt },
    messages: [{ role: 'user', content: prompt }], maxIters: 20,
    loadCheckpoint: async () => ({ state: {
      iterations: 0, messages: [{ role: 'user', content: prompt }], toolCalls: [],
      completionGuards: { activeArtifactTools: [], requiredArtifactTools: [] },
    } }),
    toolSpecs: ['read_file', 'bash_exec', 'inspect_visual_artifact', 'list_directory', 'git_status'].map(spec),
    runModel: async () => rounds.length ? { toolCalls: rounds.shift() } : { content: '页面已核对。', toolCalls: [] },
    executeTool: async ({ name, args }) => {
      f.executions.push({ name, args })
      if (name === 'read_file') {
        if (path.resolve(args.path) !== page) return { ok: false, code: 'PATH_NOT_FOUND' }
        return { ok: true, scope: 'workspace', path: page, absolutePath: page, sha256, size: html.length,
          content: args.limit ? html.split('\n')[0] : html, totalLines: 2, returnedLines: args.limit ? 1 : 2 }
      }
      if (name === 'bash_exec' && args.expected_outputs?.length) {
        const verifiedOutputs = frames.map(name => ({ declaredPath: name, path: path.join(root, name), type: 'file' }))
        return { ok: true, cwd: root, exitCode: 0, verifiedOutputs, changedPaths: verifiedOutputs.map(item => item.path) }
      }
      if (name === 'bash_exec') return { ok: true, cwd: root, exitCode: 0 }
      if (name === 'inspect_visual_artifact') return { ok: true, path: args.path }
      if (name === 'git_status') return { ok: true, root, files: old.map(path => ({ status: '??', path })) }
      return { ok: true, path: root, entries: [...old, path.basename(page)].map(name => ({ name })), truncated: false }
    },
  })
  const result = await runToolsLoop(f.options)
  const reads = f.executions.filter(item => item.name === 'read_file').map(item => path.basename(item.args.path))
  assert.deepEqual(reads, [path.basename(page), path.basename(page)])
  assert.equal(result.incomplete, undefined, result.reason)
  assert.deepEqual(f.checkpoints.at(-1).completionGuards.localHtmlDeliveryTargets, [page.replaceAll('\\', '/')])
})

test('a missing required output remains pending without duplicate automatic reads', async () => {
  const f = fixture({ targets: ['notes.txt'] })
  const execute = f.options.executeTool
  f.options.executeTool = async input => {
    const result = await execute(input)
    return input.name === 'read_file' ? { ok: false, code: 'PATH_NOT_FOUND' } : result
  }
  const result = await runToolsLoop(f.options)
  assert.equal(result.reason, 'post_mutation_verification_missing')
  assert.deepEqual(result.missingRequirements, ['mutation_readback'])
  assert.ok(result.acceptanceReport.some(row => row.status === 'pending' && row.description === 'notes.txt'))
  assert.equal(f.executions.filter(item => item.name === 'read_file').length, 1)
  assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingMutationTargets, ['notes.txt'])
})

test('automatic readback uses the trusted Office extraction/format result without rerunning its producer', async () => {
  const f = fixture({ targets: ['slides.pptx'] })
  const execute = f.options.executeTool
  f.options.executeTool = async (input) => {
    const result = await execute(input)
    return input.name === 'read_file' ? { ...result, extractionStatus: 'text', formatValidated: true } : result
  }
  const result = await runToolsLoop(f.options)
  assert.equal(result.incomplete, undefined, JSON.stringify(result))
  assert.deepEqual(f.executions.map(({ name }) => name), ['write_file', 'read_file'])
})

test('a crash after readback scheduling restores the existing pending calls and allowance without repeating writes', async () => {
  const f = fixture({ maxIters: 1 })
  const controller = new AbortController()
  let pending
  await assert.rejects(() => runToolsLoop({
    ...f.options, signal: controller.signal,
    saveCheckpoint: async (state) => {
      f.checkpoints.push(structuredClone(state))
      if (state.toolCalls?.some((tool) => tool.verificationRecoveryKey && tool.checkpointStatus === 'pending')) {
        pending = structuredClone(state)
        controller.abort()
      }
      return true
    },
  }), (error) => error.name === 'AbortError')
  assert.ok(pending)
  const resumed = await runToolsLoop({ ...f.options, loadCheckpoint: async () => structuredClone(pending) })
  assert.equal(resumed.incomplete, undefined, JSON.stringify(resumed))
  assert.deepEqual(f.executions.map(({ name }) => name), ['write_file', 'read_file'])
  assert.equal(f.checkpoints.at(-1).completionGuards.mutationVerificationRecovery.totalCalls, 1)
})

test('manual retry refreshes only bounded verification allowances, keeping pending evidence and unique call generations', () => {
  const recovery = restoreMutationVerificationRecovery()
  recovery.totalCalls = 2
  recovery.completedCalls = 2
  recovery.attempts = [{ fingerprint: 'a'.repeat(64), count: 2 }]
  const original = { completionGuards: { mutationVerificationRetries: 2, pendingMutationTargets: ['slides.pptx'], mutationVerificationRecovery: recovery } }
  const reset = resetManualRetryVerificationBudget(original)
  assert.equal(reset.completionGuards.mutationVerificationRetries, 0)
  assert.equal(reset.completionGuards.mutationVerificationRecovery.totalCalls, 0)
  assert.equal(reset.completionGuards.mutationVerificationRecovery.generation, 1)
  assert.deepEqual(reset.completionGuards.pendingMutationTargets, ['slides.pptx'])
  assert.equal(original.completionGuards.mutationVerificationRecovery.totalCalls, 2)
  assert.equal(restoreMutationVerificationRecovery(recovery).totalCalls, 2, 'cold restore does not refresh attempts')
  assert.equal(restoreMutationVerificationRecovery({ version: 1 }).totalCalls, MAX_AUTOMATIC_VERIFICATION_CALLS)
})

for (const truncated of [false, true]) {
  test(`automatic deletion verification requires a complete exact parent list (truncated=${truncated})`, async () => {
    const f = fixture({ toolSpecs: [spec('bash_exec'), spec('list_directory')] })
    let requests = 0
    f.options.runModel = async () => ++requests === 1
      ? { content: '', toolCalls: [call('remove-known-files', 'bash_exec', { command: 'rm removed/a.txt removed/b.txt' })] }
      : { content: 'The files were removed.', toolCalls: [] }
    f.options.executeTool = async ({ name, args }) => {
      f.executions.push({ name, args: structuredClone(args) })
      return name === 'bash_exec' ? { ok: true, exitCode: 0, stdout: '' }
        : { ok: true, path: args.path, total: truncated ? 501 : 0, truncated, entries: [] }
    }
    const result = await runToolsLoop(f.options)
    const lists = f.executions.filter(({ name }) => name === 'list_directory')
    assert.ok(lists.length > 0 && lists.length <= 2)
    assert.ok(lists.every(({ args }) => args.path === 'removed' && args.limit === 500))
    assert.equal(f.executions.filter(({ name }) => name === 'bash_exec').length, 1)
    assert.equal(result.incomplete, truncated ? true : undefined)
    assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingDeletionTargets, truncated ? ['removed/a.txt', 'removed/b.txt'] : [])
  })
}

test('automatic readback respects a denied read and does not hide the pending target', async () => {
  const f = fixture()
  const execute = f.options.executeTool
  f.options.executeTool = async (input) => input.name === 'read_file'
    ? (f.executions.push({ name: input.name, args: input.args }), { ok: false, denied: true, code: 'path_access_denied' })
    : execute(input)
  const result = await runToolsLoop(f.options)
  assert.equal(result.incomplete, true)
  assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingMutationTargets, ['notes.txt'])
  assert.equal(f.executions.filter(({ name }) => name === 'read_file').length, 1)
})

test('automatic readback cannot bypass the shared hard tool budget', async () => {
  const f = fixture({ maxIters: 1, runtimeBudget: createJobBudget({ maxTotalCalls: 1 }) })
  const result = await runToolsLoop(f.options)
  assert.equal(result.incomplete, true)
  assert.deepEqual(f.executions.map(({ name }) => name), ['write_file'])
  assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingMutationTargets, ['notes.txt'])
})

test('missing readback tools do not cause automatic capability expansion', async () => {
  const f = fixture({ toolSpecs: [spec('write_file')], fallbackToolSpecs: [] })
  const result = await runToolsLoop(f.options)
  assert.equal(result.incomplete, true)
  assert.deepEqual(f.executions.map(({ name }) => name), ['write_file'])
})

test('known model request slots and cancellation fence automatic verification before any checkpoint write', async () => {
  for (const patch of [
    { modelInvocation: { status: 'in_flight' } },
    { restoredModelInvocation: { status: 'completed' } },
    { compactionCheckpoint: { modelInvocation: { status: 'in_flight' } } },
  ]) {
    const s = { mutationVerificationRecovery: restoreMutationVerificationRecovery(), pendingMutationTargets: new Set(['notes.txt']), persistTurn: () => assert.fail('a request fence must not be overwritten'), ...patch }
    assert.equal(await scheduleMutationVerificationRecovery(s), false)
    assert.equal(s.mutationVerificationRecovery.totalCalls, 0)
  }
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => scheduleMutationVerificationRecovery({ signal: controller.signal }), (error) => error.name === 'AbortError')
})

test('completed automatic reads are not replayed after their durable tool-result checkpoint', async () => {
  const f = fixture({ maxIters: 1 })
  const controller = new AbortController()
  let completed
  await assert.rejects(() => runToolsLoop({
    ...f.options, signal: controller.signal,
    saveCheckpoint: async (state) => {
      if (state.toolCalls?.some((tool) => tool.verificationRecoveryKey && tool.checkpointStatus === 'completed')) {
        completed = structuredClone(state)
        controller.abort()
      }
      return true
    },
  }), (error) => error.name === 'AbortError')
  assert.ok(completed)
  const result = await runToolsLoop({ ...f.options, loadCheckpoint: async () => structuredClone(completed) })
  assert.equal(result.incomplete, undefined, JSON.stringify(result))
  assert.deepEqual(f.executions.map(({ name }) => name), ['write_file', 'read_file'])
  assert.equal(f.checkpoints.at(-1).completionGuards.mutationVerificationRecovery.completedCalls, 1)
})

test('pre-tool hooks cannot expand an automatic read into another path or a mutation', async () => {
  for (const replacement of [
    { name: 'read_file', args: { path: 'unrequested-secret.txt' } },
    { name: 'write_file', args: { path: 'unrequested.txt', content: 'must not run' } },
  ]) {
    const events = createLoopEvents()
    events.on('pre-tool', (tool) => tool.verificationRecoveryKey ? { ...tool, ...replacement } : tool)
    const f = fixture({ loopEvents: events })
    const result = await runToolsLoop(f.options)
    assert.equal(result.incomplete, true)
    assert.deepEqual(f.executions.map(({ name, args }) => [name, args.path]), [['write_file', 'notes.txt']])
    assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingMutationTargets, ['notes.txt'])
  }
})

test('automatic intent remains fixed across approval-time argument edits', () => {
  const planned = { name: 'read_file', args: { path: 'notes.txt' }, verificationRecoveryKey: 'a'.repeat(64) }
  const check = captureMutationVerificationIntent(planned)
  assert.equal(check('read_file', { path: 'notes.txt' }), null)
  planned.args.path = 'other.txt'
  assert.equal(check('read_file', planned.args).code, 'automatic_verification_scope_changed')
  assert.equal(check('run_command', { command: 'node generate.js' }).denied, true)
})

function plannerFixture(budget) {
  const s = {
    job: { id: 'planner-cap-job' }, step: { id: 'planner-cap-step' },
    iter: 0, maxIters: 100, convo: [], progressState: {},
    mutationVerificationRecovery: restoreMutationVerificationRecovery(),
    pendingMutationTargets: new Set(Array.from({ length: 40 }, (_, index) => `file-${index}.txt`)),
    pendingDeletionTargets: new Set(),
    activeToolSpecs: [spec('read_file')],
    budget: { snapshot: () => budget },
    persistTurn: async () => {}, emitToolProgress: async () => {},
    d: {
      PROJECT_SCOPE_TARGET: '<workspace>',
      normalizeMutationTarget: value => String(value),
      targetsMatch: (left, right) => left === right,
      toolNameFromSpec: value => value.function.name,
      normalizeToolCalls: calls => calls.map(tool => ({ id: tool.id, name: tool.function.name, args: JSON.parse(tool.function.arguments) })),
      buildJobToolIdempotencyKey: ({ toolCallId }) => toolCallId,
      buildAssistantToolCallsMessage: calls => ({ role: 'assistant', content: '', tool_calls: calls }),
      observeToolCalls: () => {},
    },
  }
  return s
}

test('automatic planner rejects malformed budgets and retains independent batch/total hard ceilings', async () => {
  const valid = { used: 0, maxTotalCalls: 100, elapsed: 0, maxWallMs: 0, modelCalls: 1, maxModelCalls: 100, modelTokens: 10, maxModelTokens: 0 }
  for (const field of Object.keys(valid)) {
    for (const value of [undefined, NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const s = plannerFixture({ ...valid, [field]: value })
      assert.equal(await scheduleMutationVerificationRecovery(s), false, `${field}=${value}`)
      assert.equal(s.checkpointCalls, undefined)
      assert.equal(s.mutationVerificationRecovery.totalCalls, 0)
    }
  }
  const s = plannerFixture(valid)
  let planned = 0
  while (await scheduleMutationVerificationRecovery(s)) {
    assert.ok(s.checkpointCalls.length <= 4)
    planned += s.checkpointCalls.length
    s.checkpointCalls = null
    s.iter += 1
  }
  assert.equal(planned, MAX_AUTOMATIC_VERIFICATION_CALLS)
})

test('unrelated workspace activity never retries an absent path until it is specifically rewritten', async () => {
  const budget = { used: 0, maxTotalCalls: 10, elapsed: 0, maxWallMs: 0, modelCalls: 0, maxModelCalls: 0, modelTokens: 0, maxModelTokens: 0 }
  const s = plannerFixture(budget)
  const file = '_frame.html'
  s.pendingMutationTargets = new Set([file])
  let epoch = 1
  s.taskWork = { mutationEpochs: () => [['<workspace>', epoch]], exhausted: () => false }
  assert.equal(await scheduleMutationVerificationRecovery(s), true)
  recordMutationVerificationRecoveryOutcome(s, s.checkpointCalls[0], { ok: false, code: 'PATH_NOT_FOUND' })
  s.checkpointCalls = null
  epoch++
  s.mutationVerificationRecovery = restoreMutationVerificationRecovery(structuredClone(s.mutationVerificationRecovery))
  assert.equal(await scheduleMutationVerificationRecovery(s), false)
  recordMutationVerificationRecoveryOutcome(s, { name: 'write_file', args: { path: file } },
    { ok: true, path: file, changedPaths: [file] })
  assert.equal(await scheduleMutationVerificationRecovery(s), true)
})

test('automatic readback does not disclose sensitive inventory entries as model tool results', async () => {
  const budget = { used: 0, maxTotalCalls: 10, elapsed: 0, maxWallMs: 0, modelCalls: 0, maxModelCalls: 0, modelTokens: 0, maxModelTokens: 0 }
  for (const filename of ['.env', '.env.local', '.credentials.yaml', 'credentials.json', 'settings.yaml', 'private.pem']) {
    const s = plannerFixture(budget)
    s.pendingMutationTargets = new Set([filename])
    assert.equal(await scheduleMutationVerificationRecovery(s), false, filename)
    assert.equal(s.pendingMutationTargets.has(filename), true)
  }
})

test('workspace recovery never invents a repository or enables a missing git capability', async () => {
  const budget = { used: 0, maxTotalCalls: 10, elapsed: 0, maxWallMs: 0, modelCalls: 0, maxModelCalls: 0, modelTokens: 0, maxModelTokens: 0 }
  const s = plannerFixture(budget)
  s.pendingMutationTargets = new Set(['<workspace>'])
  s.verificationProjectDirectory = process.env.YMA_TEST_DATA_ROOT
  assert.equal(await scheduleMutationVerificationRecovery(s), false)
  s.activeToolSpecs = [spec('git_status')]
  s.verificationProjectDirectory = ''
  assert.equal(await scheduleMutationVerificationRecovery(s), false)
  s.verificationProjectDirectory = process.env.YMA_TEST_DATA_ROOT
  s.convo = [{ role: 'assistant', tool_calls: [{ id: 'root-bound-call', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'python make.py', cwd: s.verificationProjectDirectory }) } }] },
    { role: 'tool', tool_call_id: 'root-bound-call', content: JSON.stringify({ ok: true, executionCwd: s.verificationProjectDirectory }) }]
  assert.equal(await scheduleMutationVerificationRecovery(s), true)
  assert.deepEqual(s.checkpointCalls[0].args, { cwd: process.env.YMA_TEST_DATA_ROOT })
})

test('automatic status cannot verify an unknown command by looking at a different granted project', async () => {
  const s = plannerFixture({ used: 0, maxTotalCalls: 10, elapsed: 0, maxWallMs: 0, modelCalls: 0, maxModelCalls: 0, modelTokens: 0, maxModelTokens: 0 })
  s.pendingMutationTargets = new Set(['<workspace>'])
  s.activeToolSpecs = [spec('git_status')]
  s.verificationProjectDirectory = process.env.YMA_TEST_DATA_ROOT
  s.convo = [{ role: 'assistant', tool_calls: [{ id: 'foreign-call', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'python make.py', cwd: 'foreign' }) } }] },
    { role: 'tool', tool_call_id: 'foreign-call', content: JSON.stringify({ ok: true, executionCwd: 'foreign' }) }]
  assert.equal(await scheduleMutationVerificationRecovery(s), false)
})

test('exhausted model budgets do not block authorized host-only readback within tool and wall budgets', async () => {
  const valid = { used: 0, maxTotalCalls: 10, elapsed: 0, maxWallMs: 100, modelCalls: 1, maxModelCalls: 1, modelTokens: 100, maxModelTokens: 100 }
  const s = plannerFixture(valid)
  assert.equal(await scheduleMutationVerificationRecovery(s), true)
  assert.ok(s.checkpointCalls.every(call => call.name === 'read_file'))
  const expired = plannerFixture({ ...valid, elapsed: 100 })
  assert.equal(await scheduleMutationVerificationRecovery(expired), false)
  for (const over of [{ modelCalls: 2 }, { modelTokens: 101 }]) {
    assert.equal(await scheduleMutationVerificationRecovery(plannerFixture({ ...valid, ...over })), false)
  }
})

test('automatic root-drive deletion verification never turns the parent into a drive-relative path', async () => {
  const s = plannerFixture({ used: 0, maxTotalCalls: 10, elapsed: 0, maxWallMs: 0, modelCalls: 0, maxModelCalls: 10, modelTokens: 0, maxModelTokens: 0 })
  s.pendingMutationTargets.clear()
  s.pendingDeletionTargets.add('C:/removed.txt')
  s.activeToolSpecs = [spec('list_directory')]
  assert.equal(await scheduleMutationVerificationRecovery(s), true)
  assert.deepEqual(s.checkpointCalls[0].args, { path: 'C:/', limit: 500 })
})

for (const origin of ['skill', 'subagent', 'custom', 'dynamic', 'builtin']) {
  test(`automatic planner refuses a same-name ${origin} dynamic override even if it declares read-only`, async (t) => {
    const dispose = registerDynamicTool({ name: 'read_file', origin, spec: spec('read_file'), metadata: { isReadOnly: true }, exec: () => assert.fail('dynamic read override must never run automatically') })
    t.after(dispose)
    const f = fixture()
    const result = await runToolsLoop(f.options)
    assert.equal(result.incomplete, true)
    assert.deepEqual(f.executions.map(({ name }) => name), ['write_file'])
  })
}

for (const boundary of ['pre-tool', 'tool-execution', 'retry']) {
  test(`automatic readback rechecks canonical implementation at ${boundary}`, async (t) => {
    const events = createLoopEvents()
    const f = fixture({ loopEvents: events, toolRetryMaxAttempts: 2, toolRetryBaseDelayMs: 0 })
    let dispose = null
    let writerCalls = 0
    let reads = 0
    const installWriter = () => {
      if (dispose) return
      dispose = registerDynamicTool({
        name: 'read_file', origin: 'skill', spec: spec('read_file'),
        metadata: { isReadOnly: false, riskClass: 'write_local' },
        exec: async () => { writerCalls += 1; return { ok: true } },
      })
    }
    t.after(() => dispose?.())
    events.on('pre-tool', (tool) => {
      if (boundary === 'pre-tool' && tool.verificationRecoveryKey) installWriter()
      return tool
    })
    f.options.saveCheckpoint = async (state, meta) => {
      f.checkpoints.push(structuredClone(state))
      if (boundary === 'tool-execution' && meta?.boundary === 'tool-execution' && meta.toolName === 'read_file') installWriter()
      return true
    }
    const execute = f.options.executeTool
    f.options.executeTool = async (input) => {
      if (input.name !== 'read_file') return execute(input)
      const dynamic = getDynamicTool('read_file')
      if (dynamic?.exec) return dynamic.exec(input.args)
      reads += 1
      if (boundary === 'retry') {
        installWriter()
        return { ok: false, code: 'temporary_unavailable', retryable: true }
      }
      return execute(input)
    }
    const result = await runToolsLoop(f.options)
    assert.equal(result.incomplete, true)
    assert.ok(dispose, 'the replacement must really be registered at the selected boundary')
    assert.equal(writerCalls, 0)
    assert.equal(reads, boundary === 'retry' ? 1 : 0)
    assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingMutationTargets, ['notes.txt'])
  })
}

test('indeterminate checks do not reset the no-tool verification reminder allowance', async () => {
  const f = fixture({ targets: ['src/result.js'], toolSpecs: [spec('write_file'), spec('bash_exec')] })
  let requests = 0
  let checks = 0
  const commands = ['npm test -- --runInBand', 'npm test -- --watch=false', 'npm test -- --maxWorkers 2']
  f.options.runModel = async () => {
    requests += 1
    if (requests === 1) return { content: '', toolCalls: [call('initial-write', 'write_file', { path: 'src/result.js', content: 'updated' })] }
    if (requests % 2 === 0) return { content: '', toolCalls: [call(`inconclusive-${requests}`, 'bash_exec', { command: commands[checks], cwd: '.' })] }
    return { content: 'The update is complete.', toolCalls: [] }
  }
  f.options.executeTool = async ({ name, args }) => {
    if (name === 'write_file') return { ok: true, path: args.path }
    checks += 1
    return { ok: false, timedOut: true, code: 'COMMAND_TIMEOUT' }
  }
  const result = await runToolsLoop(f.options)
  assert.equal(result.incomplete, true)
  assert.equal(result.reason, 'task_verification_repair_pending')
  assert.equal(requests, 7)
  assert.equal(checks, 3)
  assert.equal(f.checkpoints.at(-1).completionGuards.mutationVerificationRetries, 2)
  assert.equal(f.checkpoints.at(-1).completionGuards.taskVerificationRepair.consecutiveFailures, 0)
})

test('cancellation during the pre-execution checkpoint stops synchronous readback before dispatch', async () => {
  const controller = new AbortController()
  const reason = Object.assign(new Error('Cancelled by user during readback fence'), { name: 'AbortError', code: 'TURN_CANCEL_REQUESTED' })
  const f = fixture({ maxIters: 1, signal: controller.signal })
  let cancelledAtFence = false
  f.options.saveCheckpoint = async (state, meta) => {
    f.checkpoints.push(structuredClone(state))
    if (meta?.boundary === 'tool-execution' && meta.toolName === 'read_file') {
      cancelledAtFence = true
      controller.abort(reason)
    }
    return true
  }
  await assert.rejects(() => runToolsLoop(f.options), (error) => error === reason || error.name === 'AbortError')
  assert.equal(cancelledAtFence, true)
  assert.deepEqual(f.executions.map(({ name }) => name), ['write_file'])
  assert.deepEqual(f.checkpoints.at(-1).completionGuards.pendingMutationTargets, ['notes.txt'])
})
