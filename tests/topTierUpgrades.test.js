import test from 'node:test'
import assert from 'node:assert/strict'
import { PDFDocument } from 'pdf-lib'
import {
  applyMentionSelection,
  buildMentionItems,
  extractSessionMentionFiles,
  parseMentionQuery,
  resolveMentionMenuKey,
} from '../src/lib/mentionSuggestions.js'
import {
  detectVisualRenderers,
  renderPdfBytesPageToPng,
} from '../server/services/windowsVisualRenderer.js'
import { extractMentionsFromPrompt } from '../server/services/mentionContextService.js'
import { buildSnapshotDiff } from '../server/services/fileSnapshotDiff.js'
import { computeSessionStats, deduplicateLatestSnapshots } from '../src/lib/sessionStats.js'
import {
  extractEditDiffView,
  extractReadableFileResult,
  extractVisualInspectionView,
  extractWriteContentView,
} from '../src/lib/toolDetailFormatter.js'
import {
  applyDocumentPresetToInput,
  buildPreviewRevisionPrompt,
  deleteCustomDocumentPreset,
  loadCustomDocumentPresets,
  saveCustomDocumentPreset,
} from '../src/lib/documentPresets.js'
import {
  formatSubagentDurationMs,
  parseSubagentVisualization,
} from '../src/lib/subagentProgress.js'
import { isExplicitReadOnlyRequest, selectChatToolSpecs } from '../server/services/chatToolSelection.js'
import { editFileTool, readFileTool, writeFileTool } from '../server/adapters/fsFileTools.js'
import {
  extractGroundedLocalFileReferences,
  hasLocalReadEvidenceInConversation,
  resolveLocalReadEvidenceRequirement,
} from '../server/services/loop/localReadEvidenceGate.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { trustedInternalLoopPrincipal } from '../server/services/loop/executionScope.js'
import { resolveForFileTool } from '../server/services/fileToolPathPolicy.js'
import { validateReadBeforeOverwrite } from '../server/services/loop/localReadEvidenceGate.js'
import { prepareBackgroundPromptContext } from '../server/services/turnPromptContext.js'
import {
  collectExpectedMutationDigests,
  verifyLightModePendingMutations,
  verifySingleDeletionTargetOnDisk,
  verifySingleMutationTargetOnDisk,
} from '../server/services/loop/lightMutationDiskVerifier.js'
import { evaluateTaskAcceptance } from '../server/services/jobTaskAcceptance.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('parseMentionQuery detects active @ token at word boundary only', () => {
  assert.deepEqual(parseMentionQuery('@src'), { start: 0, end: 4, query: 'src' })
  assert.deepEqual(parseMentionQuery('请查看 @App.jsx', 12), { start: 4, end: 12, query: 'App.jsx' })
  assert.equal(parseMentionQuery('email@example.com'), null)
  assert.equal(parseMentionQuery('hello @foo bar'), null)
  assert.deepEqual(parseMentionQuery('hello @foo bar', 10), { start: 6, end: 10, query: 'foo' })
})

test('buildMentionItems merges referenced files, workspace files, and other sessions', () => {
  const referenced = extractSessionMentionFiles([
    {
      role: 'assistant',
      meta: {
        verifiedLocalFiles: [{ path: 'D:/work/report.docx', filename: 'report.docx' }],
      },
    },
  ])
  const items = buildMentionItems({
    query: 'rep',
    referencedFiles: referenced,
    workspaceFiles: [
      { kind: 'file', name: 'report.docx', relativePath: 'report.docx', path: 'D:/work/report.docx' },
      { kind: 'directory', name: 'reports', relativePath: 'reports', path: 'D:/work/reports' },
    ],
    sessions: [
      { id: 's1', title: 'Current chat' },
      { id: 's2', title: 'Report outline', workspacePath: 'D:/work' },
    ],
    activeSessionId: 's1',
  })
  assert.equal(items.length, 3)
  assert.equal(items[0].kind, 'file')
  assert.equal(items.some((i) => i.kind === 'directory' && i.label === 'reports'), true)
  assert.equal(items.some((i) => i.kind === 'session' && i.sessionId === 's2'), true)
})

test('applyMentionSelection quotes paths containing spaces and formats sessions cleanly', () => {
  const match = parseMentionQuery('分析 @re')
  const spaced = applyMentionSelection('分析 @re', match, {
    kind: 'file',
    label: 'my report.pptx',
    path: 'D:/my docs/my report.pptx',
  })
  assert.equal(spaced.nextInput, '分析 @"D:/my docs/my report.pptx" ')
  const sess = applyMentionSelection('分析 @re', match, {
    kind: 'session',
    title: '架构评审',
  }, { conversationPrefix: '对话' })
  assert.equal(sess.nextInput, '分析 @[对话: 架构评审] ')
  assert.deepEqual(resolveMentionMenuKey('Tab', 1, 3), { handled: true, selectIndex: 1 })
  assert.deepEqual(resolveMentionMenuKey('Escape', 1, 3), { handled: true, dismiss: true })
})

test('windowsVisualRenderer detects built-in PDF capability and renders PDF page to PNG', async () => {
  const caps = await detectVisualRenderers()
  assert.equal(caps.pdfBuiltin, true)
  assert.equal(caps.pdfAvailable, true)

  const doc = await PDFDocument.create()
  const page = doc.addPage([320, 200])
  page.drawText('Gugo Visual Check', { x: 24, y: 120, size: 16 })
  const pdfBytes = await doc.save()

  const rendered = await renderPdfBytesPageToPng({ bytes: pdfBytes, page: 1, dpi: 96 })
  assert.equal(rendered.page, 1)
  assert.equal(rendered.totalPages, 1)
  assert.ok(rendered.width > 0 && rendered.height > 0)
  assert.equal(rendered.buffer.subarray(0, 4).toString('hex'), '89504e47')
})

test('extractMentionsFromPrompt parses quoted paths, bare paths, and conversation mentions', () => {
  const mentions = extractMentionsFromPrompt(
    '参考 @[对话: 需求评审] 和 @"D:/docs/spec v2.md" 以及 @README.md，忽略 user@example.com',
  )
  assert.equal(mentions.length, 3)
  assert.deepEqual(mentions[0], { kind: 'session', title: '需求评审' })
  assert.deepEqual(mentions[1], { kind: 'path', rawPath: 'D:/docs/spec v2.md' })
  assert.deepEqual(mentions[2], { kind: 'path', rawPath: 'README.md' })
})

test('buildSnapshotDiff computes accurate line additions and deletions for text files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-diff-test-'))
  try {
    const beforePath = path.join(dir, 'before.md')
    const filePath = path.join(dir, 'after.md')
    fs.writeFileSync(beforePath, 'line 1\nline 2\nline 3\n', 'utf8')
    fs.writeFileSync(filePath, 'line 1\nline 2 edited\nline 3\nline 4\n', 'utf8')
    const diff = buildSnapshotDiff({ beforePath, filePath, existedBefore: true })
    assert.equal(diff.binary, false)
    assert.equal(diff.additions, 2)
    assert.equal(diff.deletions, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('computeSessionStats aggregates recorded duration, tool results, tokens, and cache coverage', () => {
  const stats = computeSessionStats([
    { role: 'user', content: 'Convert spec to PDF' },
    {
      role: 'assistant',
      meta: {
        latency: 2400,
        modelName: 'deepseek-reasoner',
        modelUsage: { promptTokens: 4000, completionTokens: 600, cacheHitTokens: 3000 },
        toolCalls: [
          { name: 'read_file', status: 'done', durationMs: 40 },
          { name: 'create_pdf', status: 'done', durationMs: 320 },
          { name: 'inspect_visual_artifact', status: 'error', durationMs: 120 },
        ],
      },
    },
  ])
  assert.equal(stats.turnCount, 1)
  assert.equal(stats.totalDurationMs, 2400)
  assert.equal(stats.totalToolCalls, 3)
  assert.equal(stats.failedToolCalls, 1)
  assert.equal(stats.totalInputTokens, 4000)
  assert.equal(stats.totalOutputTokens, 600)
  assert.equal(stats.totalCacheHitTokens, 3000)
  assert.deepEqual(stats.coverage, { turnUsage: 0, legacyUsage: 1, input: 1, output: 1, cache: 1, duration: 1, firstReply: 0 })
  assert.deepEqual(stats.tools.find((tool) => tool.name === 'inspect_visual_artifact'), { name: 'inspect_visual_artifact', count: 1, errors: 1 })
  assert.equal(deduplicateLatestSnapshots([
    { id: '2', filePath: 'D:/a.md' },
    { id: '1', filePath: 'd:/a.md' },
  ]).length, 1)
})

test('toolDetailFormatter renders inline diffs, readable files, writes, and visual previews', () => {
  const diff = extractEditDiffView('edit_file', {
    path: 'spec.md',
    old_string: 'line A\nline B',
    new_string: 'line A\nline B updated',
  })
  assert.equal(diff.path, 'spec.md')
  assert.equal(diff.lines.filter((l) => l.type === 'del').length, 2)
  assert.equal(diff.lines.filter((l) => l.type === 'add').length, 2)

  const read = extractReadableFileResult('read_file', JSON.stringify({
    ok: true, content: '# 标题\n正文内容', startLine: 1, endLine: 2, totalLines: 2,
  }))
  assert.equal(read.text, '# 标题\n正文内容')
  assert.match(read.meta, /L1–L2/)

  const written = extractWriteContentView('write_file', { path: 'out.md', content: 'a\nb\nc' })
  assert.equal(written.lineCount, 3)

  const visual = extractVisualInspectionView('inspect_visual_artifact', JSON.stringify({
    ok: true, path: 'deck.pptx', width: 960, height: 540, page: 1, totalPages: 8, renderer: 'powerpoint-com',
  }))
  assert.deepEqual(visual.badges, ['960×540', '1/8', 'powerpoint-com'])
})

test('selectChatToolSpecs(light) keeps session tools append-only across follow-up and artifact turns', () => {
  const catalog = [
    'search_tools', 'load_skill', 'request_clarification', 'request_directory', 'set_deliverables',
    'read_file', 'list_directory', 'grep_code', 'find_files', 'write_file', 'edit_file',
    'apply_patch', 'bash_exec', 'git_status', 'git_diff', 'lsp', 'Agent', 'manage_todos',
    'web_search', 'fetch_url', 'inspect_visual_artifact', 'pdf_info', 'create_docx', 'create_pdf',
  ].map((name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }))

  const turn1 = selectChatToolSpecs({
    userPrompt: '先帮我调研并修改这份计划.docx，同时看下 PDF 元数据',
    specs: catalog.filter((s) => s.function.name !== 'create_pdf'),
    loopPolicyMode: 'light',
  }).map((s) => s.function.name)
  assert.ok(turn1.includes('inspect_visual_artifact'))

  // Simulate Turn 2: a terse follow-up or artifact-only request where prior turn also activated pdf_info.
  const priorSessionTools = [...turn1, 'pdf_info']
  const turn2ArtifactOnly = selectChatToolSpecs({
    userPrompt: '再帮我出一版 PDF',
    specs: catalog.filter((s) => s.function.name !== 'create_docx'),
    loopPolicyMode: 'light',
    historicalToolNames: priorSessionTools,
  }).map((s) => s.function.name)

  for (const name of ['bash_exec', 'write_file', 'edit_file', 'inspect_visual_artifact', 'pdf_info']) {
    assert.ok(turn2ArtifactOnly.includes(name), `expected ${name} to remain append-only on follow-up`)
  }
  assert.equal(turn2ArtifactOnly.includes('create_docx'), false, 'prior generator must never leak')

  // Security boundaries still strictly win over historicalToolNames.
  const readOnly = selectChatToolSpecs({
    userPrompt: '只读分析，不要修改任何文件',
    specs: catalog,
    loopPolicyMode: 'light',
    historicalToolNames: priorSessionTools,
  }).map((s) => s.function.name)
  assert.equal(readOnly.includes('write_file'), false)
  assert.equal(readOnly.includes('bash_exec'), false)

  const toolFree = selectChatToolSpecs({
    userPrompt: 'Do not use any tools, just answer directly: what is 2+2?',
    specs: catalog,
    loopPolicyMode: 'light',
    historicalToolNames: priorSessionTools,
  })
  assert.deepEqual(toolFree, [])

  // Code-level input immutability contracts must not falsely trip file-level read-only boundaries.
  assert.equal(
    isExplicitReadOnlyRequest('Repair src/template.js. Do not mutate template or values. Run the project checks.'),
    false,
  )
  assert.equal(
    isExplicitReadOnlyRequest('Repair the shared record merging used by src/records.js and src/summary.js. mergeById(left, right) must return unique ids. Do not mutate the inputs. Run the project checks.'),
    false,
  )
  assert.equal(
    isExplicitReadOnlyRequest('Do not modify any files in this workspace.'),
    true,
  )
  // Adversarial read-only checks: broad words like "state" or "repository" must still enforce read-only.
  assert.equal(
    isExplicitReadOnlyRequest('Inspect the codebase. Do not mutate state.'),
    true,
  )
  assert.equal(
    isExplicitReadOnlyRequest('Check the workspace. Do not mutate the repository.'),
    true,
  )
  assert.equal(
    isExplicitReadOnlyRequest('只看代码，不要改动状态。'),
    true,
  )
})

test('documentPresets persists custom templates and builds visual preview revision prompts', () => {
  const store = new Map()
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  }
  assert.deepEqual(loadCustomDocumentPresets(storage), [])
  const afterSave = saveCustomDocumentPreset({ title: '周报模板', prompt: '按三段式输出周报' }, storage)
  assert.equal(afterSave.length, 1)
  assert.equal(loadCustomDocumentPresets(storage)[0].title, '周报模板')

  const merged = applyDocumentPresetToInput('@report.docx', '按三段式输出周报')
  assert.equal(merged, '@report.docx\n\n按三段式输出周报')
  assert.equal(applyDocumentPresetToInput(merged, '按三段式输出周报'), merged)

  const afterDelete = deleteCustomDocumentPreset(afterSave[0].id, storage)
  assert.deepEqual(afterDelete, [])

  const visualPrompt = buildPreviewRevisionPrompt({
    filePath: 'D:/docs/Q4 Deck.pptx',
    filename: 'Q4 Deck.pptx',
    location: '第 3 页',
    note: '字体太小，增大标题字号并拆分两栏',
  })
  assert.match(visualPrompt, /@"D:\/docs\/Q4 Deck\.pptx"/)
  assert.match(visualPrompt, /第 3 页/)
  assert.match(visualPrompt, /inspect_visual_artifact/)

  const textPrompt = buildPreviewRevisionPrompt({
    filePath: 'D:/docs/notes.md',
    filename: 'notes.md',
    note: '补充风险章节',
  })
  assert.match(textPrompt, /@D:\/docs\/notes\.md/)
  assert.doesNotMatch(textPrompt, /inspect_visual_artifact/)
})

test('parseSubagentVisualization tracks parallel live progress events and persisted runs', () => {
  const liveOutput = [
    JSON.stringify({ kind: 'member_start', index: 0, total: 2, type: 'explorer', description: '检查文档结构' }),
    JSON.stringify({ kind: 'member_start', index: 1, total: 2, type: 'reviewer', description: '核对排版格式' }),
    JSON.stringify({ kind: 'tool_start', index: 0, toolCallId: 'c1', name: 'read_file', target: 'spec.docx' }),
    JSON.stringify({ kind: 'tool_result', index: 0, toolCallId: 'c1', name: 'read_file', ok: true }),
    JSON.stringify({ kind: 'tool_start', index: 1, toolCallId: 'c2', name: 'inspect_visual_artifact', target: 'spec.docx' }),
    JSON.stringify({ kind: 'member_done', index: 0, status: 'completed', ok: true, durationMs: 1420 }),
  ].join('\n') + '\n'

  const live = parseSubagentVisualization({
    args: {
      tasks: [
        { subagent_type: 'explorer', description: '检查文档结构', prompt: 'read' },
        { subagent_type: 'reviewer', description: '核对排版格式', prompt: 'review' },
      ],
    },
    liveOutput,
    callStatus: 'running',
  })
  assert.equal(live.isParallel, true)
  assert.equal(live.totalCount, 2)
  assert.equal(live.completedCount, 1)
  assert.equal(live.totalSteps, 2)
  assert.equal(live.members[0].status, 'completed')
  assert.equal(live.members[1].status, 'running')
  assert.equal(live.members[1].activeTool?.name, 'inspect_visual_artifact')
  assert.equal(formatSubagentDurationMs(1420), '1.4s')

  const done = parseSubagentVisualization({
    args: {
      tasks: [
        { subagent_type: 'explorer', description: '检查文档结构', prompt: 'read' },
        { subagent_type: 'reviewer', description: '核对排版格式', prompt: 'review' },
      ],
    },
    result: {
      ok: true,
      parallel: true,
      runs: [
        { ok: true, type: 'explorer', description: '检查文档结构', status: 'completed', durationMs: 1420, steps: [{ toolCallId: 'c1', name: 'read_file', target: 'spec.docx', status: 'success' }], result: '结构完整' },
        { ok: true, type: 'reviewer', description: '核对排版格式', status: 'completed', durationMs: 2100, steps: [{ toolCallId: 'c2', name: 'inspect_visual_artifact', target: 'spec.docx', status: 'success' }], result: '排版清晰' },
      ],
    },
    callStatus: 'success',
  })
  assert.equal(done.completedCount, 2)
  assert.equal(done.members[1].result, '排版清晰')
  assert.equal(done.members[1].steps[0].status, 'success')
})

test('writeFileTool and editFileTool enforce optional expected_sha256 optimistic lock (FS_STALE_VERSION)', async () => {
  const prevFs = process.env.WORKSPACE_FS_ENABLED
  const prevRoot = process.env.WORKSPACE_ROOT
  const prevTrusted = process.env.WORKSPACE_SHARED_TRUSTED
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-sha-lock-'))
  process.env.WORKSPACE_FS_ENABLED = '1'
  process.env.WORKSPACE_ROOT = tmpDir
  process.env.WORKSPACE_SHARED_TRUSTED = '1'
  try {
    const filePath = 'spec.md'
    const firstWrite = await writeFileTool({ path: filePath, content: '# v1\nhello\n' })
    assert.equal(firstWrite.ok, true)
    const read1 = await readFileTool({ path: filePath })
    assert.equal(read1.sha256, firstWrite.sha256)

    // Matching expected_sha256 succeeds on edit_file.
    const editOk = await editFileTool({
      path: filePath,
      old_string: 'hello',
      new_string: 'world',
      expected_sha256: read1.sha256,
    })
    assert.equal(editOk.ok, true)
    assert.notEqual(editOk.sha256, read1.sha256)

    // Stale expected_sha256 is rejected with 409 FS_STALE_VERSION on both edit_file and write_file.
    await assert.rejects(
      () => editFileTool({
        path: filePath,
        old_string: 'world',
        new_string: 'stale',
        expected_sha256: read1.sha256,
      }),
      (err) => err?.code === 'FS_STALE_VERSION' && err?.statusCode === 409 && err?.observedSha256 === editOk.sha256,
    )
    await assert.rejects(
      () => writeFileTool({
        path: filePath,
        content: '# overwritten blindly\n',
        expected_sha256: read1.sha256,
      }),
      (err) => err?.code === 'FS_STALE_VERSION' && err?.statusCode === 409,
    )

    // Invalid checksum format fails with 400 FS_CHECKSUM_INVALID.
    await assert.rejects(
      () => writeFileTool({ path: filePath, content: 'x', expected_sha256: 'not-a-sha' }),
      (err) => err?.code === 'FS_CHECKSUM_INVALID' && err?.statusCode === 400,
    )

    // Explicit invalid locks must not become an unlocked write via coercion.
    const invalidLocks = [
      { expected_sha256: '  ' }, { expected_sha256: '' }, { expected_sha256: false }, { expected_sha256: 0 },
      { expected_sha256: null }, { expected_sha256: [editOk.sha256] }, { expectedSha256: null },
      { expected_sha256: null, expectedSha256: editOk.sha256 },
    ]
    const isInvalidLock = error => error?.code === 'FS_CHECKSUM_INVALID' && error?.statusCode === 400
      && error?.hint?.includes('read_file')
    for (const lock of invalidLocks) {
      await assert.rejects(() => editFileTool({ path: filePath, old_string: 'world', new_string: 'invalid edit', ...lock }), isInvalidLock)
      await assert.rejects(() => writeFileTool({ path: filePath, content: 'invalid write', ...lock }), isInvalidLock)
      assert.equal((await readFileTool({ path: filePath })).sha256, editOk.sha256)
    }

    // Fresh expected_sha256 succeeds on write_file.
    const writeOk = await writeFileTool({
      path: filePath,
      content: '# v2\nupdated\n',
      expected_sha256: editOk.sha256,
    })
    assert.equal(writeOk.ok, true)
    const camelAliasEdit = await editFileTool({ path: filePath, old_string: 'updated', new_string: 'final',
      expectedSha256: writeOk.sha256.toUpperCase() })
    assert.equal(camelAliasEdit.ok, true)
    assert.equal(fs.readFileSync(path.join(tmpDir, filePath), 'utf8'), '# v2\nfinal\n')
  } finally {
    if (prevFs === undefined) delete process.env.WORKSPACE_FS_ENABLED
    else process.env.WORKSPACE_FS_ENABLED = prevFs
    if (prevRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = prevRoot
    if (prevTrusted === undefined) delete process.env.WORKSPACE_SHARED_TRUSTED
    else process.env.WORKSPACE_SHARED_TRUSTED = prevTrusted
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('localReadEvidenceGate blocks ungrounded local-file answers until a read succeeds, without blocking general Q&A', async () => {
  assert.deepEqual(extractGroundedLocalFileReferences('总结一下 README.md 的核心要点'), ['README.md'])
  assert.deepEqual(extractGroundedLocalFileReferences('什么是 Node.js 的事件循环？'), [])
  assert.deepEqual(extractGroundedLocalFileReferences('看看 https://example.com/guide.html 写了什么'), [])

  const mentionedConvo = [
    { role: 'system', content: '[MENTIONED CONTEXT]\n--- File: README.md ---\nHello' },
    { role: 'user', content: '总结一下 README.md' },
  ]
  assert.equal(hasLocalReadEvidenceInConversation(mentionedConvo), true)
  const reqWithMention = resolveLocalReadEvidenceRequirement({
    job: { origin: 'chat' },
    activeToolSpecs: SERVER_TOOL_SPECS,
    userText: '总结一下 README.md',
    messages: mentionedConvo,
  })
  assert.equal(reqWithMention.required, false)

  // End-to-end loop test: first model response tries to answer without reading README.md -> nudged -> reads -> succeeds.
  let modelTurns = 0
  let readCalled = false
  const readSpec = SERVER_TOOL_SPECS.find((spec) => spec?.function?.name === 'read_file')
  const searchSpec = SERVER_TOOL_SPECS.find((spec) => spec?.function?.name === 'search_tools')
  const result = await runToolsLoop({
    approvalPrincipal: trustedInternalLoopPrincipal(),
    job: {
      id: 'local-read-gate-test',
      userId: null,
      origin: 'chat',
      prompt: '请总结一下 README.md 的主要功能',
      userPrompt: '请总结一下 README.md 的主要功能',
    },
    step: { id: 'local-read-gate-step', kind: 'chat' },
    messages: [{ role: 'user', content: '请总结一下 README.md 的主要功能' }],
    toolSpecs: [readSpec, searchSpec],
    fallbackToolSpecs: [readSpec, searchSpec],
    loopPolicyMode: 'light',
    maxIters: 4,
    enableToolHooks: false,
    runModel: async () => {
      modelTurns += 1
      if (modelTurns === 1) {
        return { content: '（未读文件就猜的回答）这是一个通用项目。', toolCalls: [], finishReason: 'stop' }
      }
      if (modelTurns === 2) {
        return {
          content: '',
          toolCalls: [{ id: 'read-1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } }],
        }
      }
      return { content: '根据 README.md 实际内容，这是 Gugo 本地工作台。', toolCalls: [], finishReason: 'stop' }
    },
    executeTool: async ({ name }) => {
      if (name === 'read_file') readCalled = true
      return { ok: true, path: 'README.md', content: '# Gugo\nLocal AI workbench.' }
    },
  })
  assert.equal(readCalled, true, 'must read README.md before accepting final answer')
  assert.equal(modelTurns, 3)
  assert.match(result.text, /Gugo 本地工作台/)
})

test('validateReadBeforeOverwrite blocks editing unread existing files (FILE_READ_REQUIRED) and allows new or read files', async () => {
  const prevFs = process.env.WORKSPACE_FS_ENABLED
  const prevRoot = process.env.WORKSPACE_ROOT
  const prevTrusted = process.env.WORKSPACE_SHARED_TRUSTED
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-read-before-write-'))
  process.env.WORKSPACE_FS_ENABLED = '1'
  process.env.WORKSPACE_ROOT = tmpDir
  process.env.WORKSPACE_SHARED_TRUSTED = '1'
  try {
    const existing = path.join(tmpDir, 'notes.md')
    fs.writeFileSync(existing, '# Existing\n', 'utf8')

    // 1. Brand-new file is always allowed without prior read.
    assert.equal(
      validateReadBeforeOverwrite({
        resolveForFileTool,
        toolName: 'write_file',
        args: { path: 'fresh.md', content: '# New\n' },
        messages: [],
        projectDirectory: tmpDir,
      }),
      null,
    )

    const unbound = validateReadBeforeOverwrite({
      toolName: 'write_file', args: { path: 'notes.md' }, projectDirectory: tmpDir,
    })
    assert.equal(unbound.code, 'LOOP_HOST_BINDING_UNAVAILABLE')
    assert.equal(unbound.executed, false)

    // 2. Unread existing file is hard-rejected with FILE_READ_REQUIRED.
    const blocked = validateReadBeforeOverwrite({
      resolveForFileTool,
      toolName: 'write_file',
      args: { path: 'notes.md', content: '# Blind overwrite\n' },
      messages: [],
      projectDirectory: tmpDir,
    })
    assert.equal(blocked?.ok, false)
    assert.equal(blocked?.code, 'FILE_READ_REQUIRED')

    // 3. After read_file succeeds in conversation, write_file / edit_file is allowed.
    const afterRead = validateReadBeforeOverwrite({
      resolveForFileTool,
      toolName: 'edit_file',
      args: { path: 'notes.md', old_string: 'Existing', new_string: 'Updated' },
      messages: [
        { role: 'tool', name: 'read_file', content: JSON.stringify({ ok: true, path: 'notes.md', content: '# Existing\n' }) },
      ],
      projectDirectory: tmpDir,
    })
    assert.equal(afterRead, null)

    // 4. Supplying an explicit 64-char expected_sha256 bypasses unread block (and defers to sha256 check).
    const withSha = validateReadBeforeOverwrite({
      resolveForFileTool,
      toolName: 'write_file',
      args: { path: 'notes.md', content: '# With sha\n', expected_sha256: 'a'.repeat(64) },
      messages: [],
      projectDirectory: tmpDir,
    })
    assert.equal(withSha, null)
  } finally {
    if (prevFs === undefined) delete process.env.WORKSPACE_FS_ENABLED
    else process.env.WORKSPACE_FS_ENABLED = prevFs
    if (prevRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = prevRoot
    if (prevTrusted === undefined) delete process.env.WORKSPACE_SHARED_TRUSTED
    else process.env.WORKSPACE_SHARED_TRUSTED = prevTrusted
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('tightened localReadEvidenceGate rejects bash_exec/list_directory loopholes, covers project overviews, and fails closed', async () => {
  // Shell commands and directory listings do NOT satisfy file-content read evidence.
  assert.equal(
    hasLocalReadEvidenceInConversation([
      { role: 'tool', name: 'bash_exec', content: JSON.stringify({ ok: true, stdout: 'README.md' }) },
      { role: 'tool', name: 'list_directory', content: JSON.stringify({ ok: true, entries: [] }) },
    ]),
    false,
  )
  // Project-overview questions require reading when a project directory is active.
  assert.deepEqual(
    extractGroundedLocalFileReferences('这个项目是做什么的？介绍一下整体架构', { projectDirectory: 'D:/repo' }),
    ['project workspace files'],
  )
  assert.deepEqual(
    extractGroundedLocalFileReferences('这个项目是做什么的？', { projectDirectory: '' }),
    [],
  )

  // Fail-closed: if the model refuses to read after retries, the turn finishes incomplete instead of accepting fabrication.
  const readSpec = SERVER_TOOL_SPECS.find((spec) => spec?.function?.name === 'read_file')
  const searchSpec = SERVER_TOOL_SPECS.find((spec) => spec?.function?.name === 'search_tools')
  const result = await runToolsLoop({
    approvalPrincipal: trustedInternalLoopPrincipal(),
    job: {
      id: 'local-read-fail-closed',
      userId: null,
      origin: 'chat',
      prompt: '总结一下 README.md 里写了什么',
      userPrompt: '总结一下 README.md 里写了什么',
    },
    step: { id: 'local-read-fail-closed-step', kind: 'chat' },
    messages: [{ role: 'user', content: '总结一下 README.md 里写了什么' }],
    toolSpecs: [readSpec, searchSpec],
    fallbackToolSpecs: [readSpec, searchSpec],
    loopPolicyMode: 'light',
    maxIters: 5,
    enableToolHooks: false,
    runModel: async () => ({ content: '我直接猜一下这个项目的功能…', toolCalls: [], finishReason: 'stop' }),
    executeTool: async () => ({ ok: true }),
  })
  assert.equal(result.incomplete, true)
  assert.equal(result.reason, 'local_read_evidence_missing')
})

test('prepareBackgroundPromptContext omits skill catalog when includeSkillCatalog is false (D2)', () => {
  let catalogCalled = false
  const ctx = prepareBackgroundPromptContext(
    { userId: 'u1', includeSkillCatalog: false, query: 'hello' },
    {
      prepareSkillsForPrompt: () => [],
      prepareSkillCatalogForPrompt: () => {
        catalogCalled = true
        return [{ id: 's1', name: 'Skill 1', description: 'desc' }]
      },
      prepareMemoryInjectionContext: () => ({ text: '', memoryIds: [] }),
      readWorkspaceInstructions: () => null,
    },
  )
  assert.equal(catalogCalled, false)
  assert.equal(ctx.messages.some((m) => String(m.content || '').includes('load_skill')), false)
})

test('lightMutationDiskVerifier enforces real host disk SHA-256 and Office integrity instead of blind clearing', async () => {
  const prevFs = process.env.WORKSPACE_FS_ENABLED
  const prevRoot = process.env.WORKSPACE_ROOT
  const prevTrusted = process.env.WORKSPACE_SHARED_TRUSTED
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-light-verify-'))
  process.env.WORKSPACE_FS_ENABLED = '1'
  process.env.WORKSPACE_ROOT = tmpDir
  process.env.WORKSPACE_SHARED_TRUSTED = '1'
  try {
    const okWrite = await writeFileTool({ path: 'good.txt', content: 'verified content\n' })
    const expectedDigests = collectExpectedMutationDigests(
      [{ role: 'tool', name: 'write_file', content: JSON.stringify(okWrite) }],
      { projectDirectory: tmpDir },
    )
    assert.equal(
      (await verifySingleMutationTargetOnDisk('good.txt', { expectedDigests, projectDirectory: tmpDir })).verified,
      true,
    )

    // Tampered disk file fails SHA-256 verification and stays pending.
    fs.writeFileSync(path.join(tmpDir, 'good.txt'), 'tampered on disk\n', 'utf8')
    const tampered = await verifySingleMutationTargetOnDisk('good.txt', { expectedDigests, projectDirectory: tmpDir })
    assert.equal(tampered.verified, false)
    assert.equal(tampered.reason, 'sha256_mismatch')

    // Missing file fails verification.
    const missing = await verifySingleMutationTargetOnDisk('missing.txt', { projectDirectory: tmpDir })
    assert.equal(missing.verified, false)
    assert.equal(missing.reason, 'missing_on_disk')

    // Corrupt .docx fails Office OOXML format verification.
    fs.writeFileSync(path.join(tmpDir, 'broken.docx'), 'not a zip archive', 'utf8')
    const corrupt = await verifySingleMutationTargetOnDisk('broken.docx', { projectDirectory: tmpDir })
    assert.equal(corrupt.verified, false)
    assert.equal(corrupt.reason, 'office_format_invalid')

    // Deletion verification requires the file to actually be gone on disk.
    assert.equal(verifySingleDeletionTargetOnDisk('good.txt', { projectDirectory: tmpDir }).verified, false)
    assert.equal(verifySingleDeletionTargetOnDisk('already-gone.txt', { projectDirectory: tmpDir }).verified, true)

    // Full verifyLightModePendingMutations keeps unverified targets pending EVEN for custom/subagent executors (no bypass).
    const serverExec = () => {}
    const customSubagentExec = () => {}
    const state = {
      loopPolicyMode: 'light',
      executeTool: customSubagentExec,
      d: { executeServerTool: serverExec, PROJECT_SCOPE_TARGET: '<workspace>' },
      job: { userId: null },
      verificationProjectDirectory: tmpDir,
      convo: [
        { role: 'tool', name: 'write_file', content: JSON.stringify(okWrite) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'sh-1', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'echo hi > out.txt' }) } }] },
        { role: 'tool', tool_call_id: 'sh-1', name: 'bash_exec', content: JSON.stringify({ ok: true, exitCode: 0 }) },
      ],
      pendingMutationTargets: new Set(['good.txt', 'missing.txt', '<workspace>']),
      pendingDeletionTargets: new Set(['already-gone.txt', 'broken.docx', '<workspace>']),
    }
    const outcome = await verifyLightModePendingMutations(state)
    assert.equal(outcome.verifiedCount, 1) // only already-gone.txt verified!
    assert.equal(state.pendingMutationTargets.has('good.txt'), true) // tampered sha256 stayed pending
    assert.equal(state.pendingMutationTargets.has('missing.txt'), true)
    assert.equal(state.pendingMutationTargets.has('<workspace>'), true) // unattributed shell write stayed pending
    assert.equal(state.pendingDeletionTargets.has('broken.docx'), true)
    assert.equal(state.pendingDeletionTargets.has('<workspace>'), true) // unverified shell deletion stayed pending
    assert.equal(state.pendingDeletionTargets.has('already-gone.txt'), false)

    // Shell project_scope passes when the executor marked the declared output created and it validates on disk.
    const generatedPath = path.join(tmpDir, 'out.txt')
    fs.writeFileSync(generatedPath, 'generated\n', 'utf8')
    const declaredCheck = await verifySingleMutationTargetOnDisk('<workspace>', {
      projectDirectory: tmpDir,
      messages: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'sh-2', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'python gen.py', expected_outputs: ['out.txt'] }) } }] },
        { role: 'tool', tool_call_id: 'sh-2', name: 'bash_exec', content: JSON.stringify({
          ok: true, exitCode: 0, executionCwd: tmpDir, changedPaths: ['out.txt'],
          verifiedOutputs: [{ path: 'out.txt', absolutePath: generatedPath, status: 'created', type: 'file' }],
        }) },
      ],
    })
    assert.equal(declaredCheck.verified, true)
    assert.equal(declaredCheck.reason, 'shell_outputs_verified_on_disk')

    // Shell project_scope passes when followed by an explicit post-shell verification call (e.g. run_test or read-only npm test).
    const postCheck = await verifySingleMutationTargetOnDisk('<workspace>', {
      projectDirectory: tmpDir,
      messages: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'sh-3', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'python fix.py' }) } }] },
        { role: 'tool', tool_call_id: 'sh-3', name: 'bash_exec', content: JSON.stringify({ ok: true, exitCode: 0 }) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'sh-4', function: { name: 'bash_exec', arguments: JSON.stringify({ command: 'npm test' }) } }] },
        { role: 'tool', tool_call_id: 'sh-4', name: 'bash_exec', content: JSON.stringify({ ok: true, exitCode: 0 }) },
      ],
    })
    assert.equal(postCheck.verified, true)
    assert.equal(postCheck.reason, 'post_shell_verification_observed')
  } finally {
    if (prevFs === undefined) delete process.env.WORKSPACE_FS_ENABLED
    else process.env.WORKSPACE_FS_ENABLED = prevFs
    if (prevRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = prevRoot
    if (prevTrusted === undefined) delete process.env.WORKSPACE_SHARED_TRUSTED
    else process.env.WORKSPACE_SHARED_TRUSTED = prevTrusted
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('evaluateTaskAcceptance refuses evidence-free prose fallback and passes when evidence is supplied', () => {
  const noEvidence = evaluateTaskAcceptance({ text: '全部完成了，一切正常。', evidence: [] })
  assert.equal(noEvidence.verdict, 'blocked')
  assert.equal(noEvidence.source, 'fallback')

  const withEvidence = evaluateTaskAcceptance({ text: '全部完成了，一切正常。', evidence: ['npm test: 12 passed'] })
  assert.equal(withEvidence.verdict, 'pass')
  assert.deepEqual(withEvidence.evidence, ['npm test: 12 passed'])
})

test('extractShellMutationTargets ignores quoted JS/Python arrows and comparisons while still capturing real redirections', async () => {
  const { extractShellMutationTargets } = await import('../server/services/loop/heuristics/deletionTargets.js')
  const jsInline = extractShellMutationTargets({
    name: 'bash_exec',
    args: {
      command: 'node -e "import(\'./src/template.js\').then(({formatMessage})=>{const r=items.map(x=>x.id); console.log(r.length > 0)})"',
    },
  })
  assert.deepEqual([...jsInline], [])

  const realRedirect = extractShellMutationTargets({
    name: 'bash_exec',
    args: {
      command: 'echo "a => b" > out.txt && python gen.py >> "reports/q4 report.txt" 2>&1',
    },
  })
  assert.deepEqual([...realRedirect].sort(), ['out.txt', 'reports/q4 report.txt'])
})

test('auditFinalAnswerClaims catches contradicted test-pass and fabricated edit claims without false positives', async () => {
  const { auditFinalAnswerClaims } = await import('../server/services/loop/finalAnswerEvidenceReview.js')
  const { createTaskReviewer } = await import('../server/services/taskReviewer.js')
  const { createToolLoopGuard } = await import('../server/utils/toolLoopGuard.js')
  const { BUILTIN_ARTIFACT_TOOL_SPECS } = await import('../server/services/builtinArtifactToolSpecs.js')

  // 1. Claiming tests passed after latest check failed -> hardContradiction
  const failedTestClaim = auditFinalAnswerClaims('所有测试已全部通过，修复完成。', {
    execution: { mutationExecutionObserved: true },
    toolEvidence: [
      { tool: 'edit_file', arguments: '{"path":"src/a.js"}', succeeded: true, result: '{"ok":true}' },
      { tool: 'run_project_check', arguments: '{"check":"test"}', succeeded: false, result: '{"ok":false,"exitCode":1}' },
    ],
  })
  assert.equal(failedTestClaim.ok, false)
  assert.equal(failedTestClaim.hardContradiction, true)
  assert.equal(failedTestClaim.violations[0].code, 'contradicted_test_pass_claim')

  // 2. Claiming file modification when zero mutation succeeded -> hardContradiction
  const fakeEditClaim = auditFinalAnswerClaims('已修改 `src/app.js` 并修复了问题。', {
    execution: { mutationExecutionObserved: false },
    deliverables: { artifacts: [] },
    toolEvidence: [{ tool: 'read_file', arguments: '{"path":"src/app.js"}', succeeded: true, result: '{"ok":true}' }],
  })
  assert.equal(fakeEditClaim.ok, false)
  assert.equal(fakeEditClaim.hardContradiction, true)
  assert.equal(fakeEditClaim.violations[0].code, 'unverified_file_mutation_claim')

  // 3. Grounded edit + passing check -> clean
  const cleanClaim = auditFinalAnswerClaims('已修改 `src/app.js`，`npm test` 全部通过。', {
    execution: { mutationExecutionObserved: true },
    toolEvidence: [
      { tool: 'edit_file', arguments: '{"path":"src/app.js"}', succeeded: true, result: '{"ok":true}' },
      { tool: 'run_project_check', arguments: '{"check":"test"}', succeeded: true, result: '{"ok":true,"exitCode":0}' },
    ],
  })
  assert.equal(cleanClaim.ok, true)

  // 4. evaluateTaskAcceptance rejects structured pass without evidence and pass contradicted by failing evidence
  const emptyStructPass = evaluateTaskAcceptance({
    text: '<task_evaluation>{"verdict":"pass","summary":"done","issues":[],"evidence":[]}</task_evaluation>',
    evidence: [],
  })
  assert.equal(emptyStructPass.verdict, 'blocked')

  const badEvPass = evaluateTaskAcceptance({
    text: '<task_evaluation>{"verdict":"pass","summary":"done","issues":[],"evidence":["npm test: exitCode=1, 2 failed"]}</task_evaluation>',
  })
  assert.equal(badEvPass.verdict, 'fixable')

  // 5. createTaskReviewer autoSelectDistinctModel skips TTS/ASR and selects distinct chat model
  let pickedModel = null
  const reviewer = createTaskReviewer({
    reviewerModelName: '',
    autoSelectDistinctModel: true,
    availableModels: ['worker-flash', 'mimo-v2.5-tts', 'deepseek-v4-pro'],
    runReviewerModel: async ({ modelName }) => {
      pickedModel = modelName
      return '<task_evaluation>{"verdict":"pass","summary":"verified independently","issues":[],"evidence":["npm test: 0 failed"]}</task_evaluation>'
    },
  })
  const reviewed = await reviewer({
    job: { id: 'j1', userId: 'u1', prompt: 'fix', modelName: 'worker-flash' },
    step: { id: 's1', kind: 'verify' },
    text: 'done',
    evidence: ['npm test: 0 failed'],
    workerModelName: 'worker-flash',
  })
  assert.equal(pickedModel, 'deepseek-v4-pro')
  assert.equal(reviewed.verdict, 'pass')
  assert.equal(reviewed.reviewer.independent, true)
  assert.equal(reviewed.reviewer.mode, 'auto_distinct_model_review')

  // 6. toolLoopGuard catches varying-offset same-target read thrashing and resets on markProgress
  const guard = createToolLoopGuard({ maxSameTargetObservations: 4, observationWindowSize: 12 })
  for (let offset = 0; offset < 4; offset += 1) {
    const out = guard.afterCall(
      { name: 'read_file', args: { path: 'src/huge.js', offset: offset * 50, limit: 50 } },
      { ok: true, path: 'src/huge.js', content: `chunk-${offset}` },
    )
    assert.equal(out.ok, true)
  }
  const thrashed = guard.afterCall(
    { name: 'read_file', args: { path: 'src/huge.js', offset: 200, limit: 50 } },
    { ok: true, path: 'src/huge.js', content: 'chunk-4' },
  )
  assert.equal(thrashed.ok, false)
  assert.equal(thrashed.result.code, 'repeated_target_observation_thrash')
  // Snapshot hashes targets without leaking raw paths
  assert.doesNotMatch(JSON.stringify(guard.snapshot()), /src\/huge\.js/u)
  guard.markProgress()
  const afterReset = guard.afterCall(
    { name: 'read_file', args: { path: 'src/huge.js', offset: 250, limit: 50 } },
    { ok: true, path: 'src/huge.js', content: 'chunk-5' },
  )
  assert.equal(afterReset.ok, true)

  // 7. Slimmed create_pptx schema stays <= 10.5 KB while preserving strict schema contract
  assert.ok(JSON.stringify(BUILTIN_ARTIFACT_TOOL_SPECS.create_pptx).length <= 10_500)

  // 8. Code prompts containing "documented" / "documentation" / "reported" never falsely unlock create_docx
  const { allowedArtifactTools } = await import('../server/services/artifactIntent.js')
  assert.deepEqual(
    [...allowedArtifactTools('Fix src/counter.js directly using edit tools so the documented behavior matches reported specs.')],
    [],
  )
})
