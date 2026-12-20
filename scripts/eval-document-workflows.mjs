#!/usr/bin/env node
/**
 * Gugo Document & Format Workflow Eval Benchmark (`npm run eval:docs`)
 *
 * Tailored to everyday document/format/requirements workflows:
 *  A. @file / @folder / @conversation backend true context pre-injection
 *  B. DOCX / PPTX / PDF / XLSX / HTML generation + native visual self-inspection
 *  C. Chinese document & format intent routing accuracy
 *  D. Single-file red/green diff & conflict-safe rollback
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import { Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const execFileAsync = promisify(execFile)

// This CLI owns its process. Only platform settings needed by local renderers
// and the selected SQLite driver may cross the evaluation boundary.
function isolateEnvironment(root) {
  const inherited = new Set(['SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'LANG', 'LC_ALL', 'TZ', 'GUGO_SQLITE_DRIVER'])
  for (const key of Object.keys(process.env)) {
    if (!inherited.has(key.toUpperCase())) delete process.env[key]
  }
  const home = path.join(root, 'home')
  const data = path.join(root, 'data')
  const workspace = path.join(root, 'workspace')
  const scratch = path.join(root, 'tmp')
  const dirs = {
    HOME: home, USERPROFILE: home, GUGO_HOME: path.join(home, '.gugo'),
    APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'),
    TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    APP_DATA_DIR: data, GUGO_USER_DATA_DIR: data, ARTIFACT_DIR: path.join(root, '.artifacts'),
    YMA_TEST_DATA_ROOT: root, YMA_TEST_DEFAULT_OUTPUT_DIR: path.join(root, 'output'),
    WORKSPACE_ROOT: workspace,
  }
  for (const dir of new Set(Object.values(dirs))) fs.mkdirSync(dir, { recursive: true })
  Object.assign(process.env, dirs, {
    APP_DB_PATH: path.join(data, 'app.db'), GUGO_LOAD_DOTENV: '0', WORKSPACE_FS_ENABLED: '1',
  })
  process.chdir(root)
  return workspace
}

const generated = new Set()
const visuals = new Map(['PDF', 'PPTX', 'HTML'].map(format => [format, {
  status: 'SKIP', detail: 'prerequisite failed',
}]))

async function readCheckedArtifact(format, out) {
  assert.ok(out?.fullPath && fs.existsSync(out.fullPath))
  assert.equal(path.dirname(out.fullPath), process.env.ARTIFACT_DIR)
  const bytes = fs.readFileSync(out.fullPath)
  if (format === 'PDF') {
    assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-')
  } else {
    assert.equal(bytes.subarray(0, 2).toString('utf8'), 'PK')
    const { default: JSZip } = await import('jszip')
    const archive = await JSZip.loadAsync(bytes, { checkCRC32: true })
    const parts = { DOCX: 'word/document.xml', PPTX: 'ppt/slides/slide1.xml', XLSX: 'xl/worksheets/sheet1.xml' }
    assert.ok(archive.file(parts[format]), 'Missing ' + parts[format])
  }
  return bytes
}

async function checkGenerated(format, out) {
  const bytes = await readCheckedArtifact(format, out)
  generated.add(format)
  return bytes
}

async function checkVisual(format, render) {
  try {
    const result = await render()
    if (result?.skip) {
      visuals.set(format, { status: 'SKIP', detail: result.skip })
      return
    }
    assert.ok(Buffer.isBuffer(result?.buffer), 'Renderer returned no PNG')
    assert.equal(result.buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    const { loadImage } = await import('@napi-rs/canvas')
    const image = await loadImage(result.buffer)
    assert.ok(image.width > 0 && image.height > 0)
    visuals.set(format, { status: 'PASS', detail: result.renderer + ' ' + image.width + 'x' + image.height + ' PNG' })
  } catch (error) {
    visuals.set(format, { status: 'FAIL', detail: error.message })
    throw error
  }
}

const results = []
async function runCase(id, category, title, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    results.push({ id, category, title, passed: true, durationMs: Date.now() - started, detail: detail || '' })
  } catch (error) {
    results.push({
      id,
      category,
      title,
      passed: false,
      durationMs: Date.now() - started,
      error: error?.message || String(error),
    })
  }
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function toolNames(selected) {
  return (Array.isArray(selected) ? selected : [])
    .map((s) => s?.function?.name)
    .filter(Boolean)
}

// The general offline suite also forbids child processes. This CLI needs local
// renderer executables, but no Node HTTP clients or outbound sockets.
function blockNetwork() {
  process.exitCode = 1
  throw new Error('eval:docs forbids network requests')
}

// Read the opt-in workflow limit before isolateEnvironment clears inherited settings.
const maxVisualSkips = process.env.GUGO_DOCS_MAX_VISUAL_SKIPS
if (maxVisualSkips !== undefined && !['0', '1'].includes(maxVisualSkips)) {
  throw new Error('GUGO_DOCS_MAX_VISUAL_SKIPS must be 0 or 1')
}

const originalCwd = process.cwd()
// Linux Chrome creates a SingletonSocket under TMPDIR. Nested test roots can
// exceed the 108-byte Unix socket address limit before Chrome draws a frame.
const tempParent = process.platform === 'linux' && Buffer.byteLength(os.tmpdir()) > 36
  ? '/tmp' : os.tmpdir()
const tmpRoot = fs.mkdtempSync(path.join(tempParent, 'gugo-doc-eval-'))
let closeDb
function cleanup() {
  try {
    closeDb?.()
  } finally {
    process.chdir(originalCwd)
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

process.once('exit', cleanup)
try {
  const workDir = isolateEnvironment(tmpRoot)
  globalThis.fetch = async () => blockNetwork()
  Socket.prototype.connect = blockNetwork
  const database = await import('../server/db.js')
  closeDb = database.closeDb
  const { grantLocalPath } = await import('../server/services/localFileAccessService.js')
  const { prepareMentionInjectionContext } = await import('../server/services/mentionContextService.js')
  const { createDocx, createPdf, createPptx, createXlsx } = await import('../server/services/artifactGen.js')
  const {
    detectVisualRenderers,
    renderHtmlFileToPng,
    renderPdfBytesPageToPng,
    renderPptxPageToPng,
  } = await import('../server/services/windowsVisualRenderer.js')
  const { selectChatToolSpecs } = await import('../server/services/chatToolSelection.js')
  const { SERVER_TOOL_SPECS, selectJobToolSpecs } = await import('../server/services/jobTools.js')
  const { allowedArtifactTools, isFileArtifactTool, resolveArtifactDeliveryTargets } = await import('../server/services/artifactIntent.js')
  const { executeServerTool } = await import('../server/services/toolLoopHeuristics.js')
  const { upsertSession } = await import('../server/services/sessionStore.js')
  const { listTurnArtifacts } = await import('../server/services/turnArtifactStore.js')
  const {
    finalizeFileSnapshot,
    getSnapshotById,
    recordFileSnapshot,
    restoreSnapshot,
  } = await import('../server/services/fileSnapshotStore.js')
  const { buildSnapshotDiff } = await import('../server/services/fileSnapshotDiff.js')

  const db = database.getDb()
  const userId = 'eval-doc-user'
  const initNow = Date.now()
  db.prepare('INSERT OR IGNORE INTO users (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(userId, 'eval@local', initNow, initNow)
  grantLocalPath({ userId, rootPath: workDir, accessMode: 'read_write', scope: 'persistent' })

  // ---- Category A: @ Mention Context Pre-Injection ----
  await runCase('A1', 'mention', '带空格路径 @文件 真上下文预注入', async () => {
    const specPath = path.join(workDir, '产品需求 v2.md')
    fs.writeFileSync(specPath, '# 产品需求文档\n- 支持导出 DOCX 与 PDF\n- 保留原始排版规范\n', 'utf8')
    const ctx = prepareMentionInjectionContext({
      userId,
      sessionId: 'cur-sess',
      query: `请按 @"${specPath}" 整理验收清单`,
    })
    assert.equal(ctx.items.length, 1)
    assert.equal(ctx.diagnostics?.count, 1)
    assert.match(ctx.text, /支持导出 DOCX 与 PDF/)
    return `preloaded ${ctx.text.length} chars`
  })

  await runCase('A2', 'mention', 'Office 二进制文档 @路径 元数据直达注入', async () => {
    const docxPath = path.join(workDir, '方案.docx')
    fs.writeFileSync(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]))
    const ctx = prepareMentionInjectionContext({
      userId,
      sessionId: 'cur-sess',
      query: `请把 @"${docxPath}" 转成标准格式`,
    })
    assert.equal(ctx.items.length, 1)
    assert.match(ctx.text, /MENTIONED BINARY\/OFFICE FILE/)
    assert.match(ctx.text, /ext=\.docx/)
    return 'binary metadata injected safely'
  })

  await runCase('A3', 'mention', '@[对话: 标题] 跨会话摘要与产物路径注入', async () => {
    const now = Date.now()
    db.prepare(`
      INSERT INTO sessions (token, id, user_id, title, expires_at, created_at, updated_at, workspace_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('prior-sess-1', 'prior-sess-1', userId, '需求评审纪要', now + 3600_000, now, now, workDir)
    db.prepare(`
      INSERT INTO messages (id, session_id, user_id, role, content, model_context_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('m-1', 'prior-sess-1', userId, 'user', '确定本周交付格式统一为 A4 PDF + 16:9 PPTX', '{}', now, now)
    db.prepare(`
      INSERT INTO messages (id, session_id, user_id, role, content, model_context_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('m-2', 'prior-sess-1', userId, 'assistant', '已记录格式标准：封面页+目录+验收表。', JSON.stringify({
      verifiedLocalFiles: [{ path: path.join(workDir, '格式规范.pdf') }],
    }), now + 1, now + 1)

    const ctx = prepareMentionInjectionContext({
      userId,
      sessionId: 'cur-sess',
      query: '延续 @[对话: 需求评审纪要] 的标准继续写终版',
    })
    assert.equal(ctx.items.length, 1)
    assert.equal(ctx.items[0].kind, 'session')
    assert.match(ctx.text, /A4 PDF \+ 16:9 PPTX/)
    assert.match(ctx.text, /格式规范\.pdf/)
    return 'cross-session transcript + file refs injected'
  })

  // ---- Category B: Document Generation & Visual Self-Inspection ----
  await runCase('B1', 'document', 'DOCX 结构化需求文档生成与 OOXML 完整性', async () => {
    const out = await createDocx({
      title: '需求规格说明书',
      paragraphs: [
        { type: 'heading1', text: '1. 项目背景与目标' },
        { type: 'paragraph', text: '统一文档格式输出标准，降低人工排版返工成本。' },
        { type: 'bullet', text: '支持 Word / PDF / PPT / Excel 四大高频格式' },
        { type: 'table', headers: ['模块', '格式', '验收项'], rows: [['需求书', 'DOCX', '标题层级完整'], ['汇报稿', 'PPTX', '视觉无重叠']] },
      ],
      userId,
    })
    const bytes = await checkGenerated('DOCX', out)
    return bytes.length + ' B valid OOXML'
  })

  await runCase('B2', 'document', 'PDF 需求文档生成', async () => {
    const out = await createPdf({
      title: '格式转换验收单',
      blocks: [
        { type: 'heading', level: 1, text: 'Format Conversion Checklist' },
        { type: 'paragraph', text: 'Verify margins, typography, and table alignment before delivery.' },
        { type: 'bullets', items: ['No clipped text', 'Consistent heading hierarchy', 'Valid embedded fonts'] },
      ],
      userId,
    })
    const bytes = await checkGenerated('PDF', out)
    // PDF.js can transfer the input buffer to its worker.
    const size = bytes.length
    await checkVisual('PDF', () => renderPdfBytesPageToPng({ bytes, page: 1, dpi: 96 }))
    return size + ' B PDF'
  })

  await runCase('B3', 'document', 'PPTX 汇报稿生成', async () => {
    const out = await createPptx({
      title: '季度文档自动化汇报',
      subtitle: '格式治理与效率提升',
      slides: [
        { title: '核心目标', bullets: ['统一需求模板', '自动化格式转换', '视觉自检零返工'] },
        { title: '交付里程碑', bullets: ['阶段一：上下文预注入', '阶段二：红绿 Diff 审阅', '阶段三：评测闭环'] },
      ],
      userId,
    })
    const bytes = await checkGenerated('PPTX', out)
    await checkVisual('PPTX', async () => {
      const caps = await detectVisualRenderers()
      // A COM server can attach to an existing Office session and call Quit.
      if (caps.powerPointProgId) return { skip: 'Office COM may reuse an existing user session' }
      if (!caps.pptxAvailable) return { skip: 'no local PPTX renderer' }
      return renderPptxPageToPng({ inputPath: out.fullPath, page: 1, width: 960 })
    })
    return bytes.length + ' B PPTX'
  })

  await runCase('B4', 'document', 'XLSX 需求台账生成', async () => {
    const xlsx = await createXlsx({
      title: '需求台账',
      sheets: [{
        name: '需求清单',
        columns: [{ header: '编号', width: 12 }, { header: '需求名称', width: 28 }, { header: '状态', width: 12 }],
        rows: [['REQ-01', '格式一键转 PDF', '已完成'], ['REQ-02', '单文件 Diff 撤回', '已完成']],
      }],
      userId,
    })
    const bytes = await checkGenerated('XLSX', xlsx)

    const htmlPath = path.join(workDir, 'summary-report.html')
    fs.writeFileSync(htmlPath, '<!doctype html><html><body style="font-family:sans-serif;padding:24px"><h1>Document QA Report</h1><p>All checks passed.</p></body></html>', 'utf8')
    await checkVisual('HTML', async () => {
      const caps = await detectVisualRenderers()
      if (!caps.htmlAvailable) return { skip: 'no local browser' }
      return renderHtmlFileToPng({ inputPath: htmlPath, width: 960, height: 540 }, {
        execBrowser: (executable, args, options) => execFileAsync(executable, [
          '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-sync', '--disable-quic', ...args,
        ], options),
      })
    })
    return bytes.length + ' B XLSX'
  })

  function routeForPrompt(userPrompt) {
    const gated = selectJobToolSpecs({ prompt: userPrompt, specs: SERVER_TOOL_SPECS })
    let decision = null
    const selected = selectChatToolSpecs({
      specs: gated,
      userPrompt,
      loopPolicyMode: 'light',
      onDecision: (d) => { decision = d },
    })
    return { names: toolNames(selected), decision }
  }

  // ---- Category C: Chinese Document & Format Intent Routing ----
  await runCase('C1', 'routing', '“把 docx 转成 pdf，原文件不要动”精准路由', async () => {
    const { names } = routeForPrompt('把这份需求文档 方案.docx 转成 pdf，原文件不要动')
    assert.equal(names.includes('create_pdf'), true)
    assert.equal(names.includes('inspect_visual_artifact'), true)
    assert.equal(names.includes('create_pptx'), false)
    assert.equal(names.includes('create_xlsx'), false)
    return `${names.length} tools selected (create_pdf + inspect_visual_artifact)`
  })

  await runCase('C2', 'routing', '“只分析 pptx 排版问题，不要修改文件”只读边界保护', async () => {
    const { names, decision } = routeForPrompt('帮我检查 汇报.pptx 的排版问题，只分析不要修改任何文件')
    assert.equal(names.includes('inspect_visual_artifact'), true)
    assert.equal(names.includes('create_pptx'), false)
    assert.equal(decision?.explicitReadOnly, true)
    return `read-only boundary preserved (${decision?.capabilityMode})`
  })

  await runCase('C3', 'routing', '“重新整理导出新的 Excel 表格”精准解锁 create_xlsx', async () => {
    const { names } = routeForPrompt('按照新模板把 需求清单 重新整理并导出成一份 Excel xlsx 表格')
    assert.equal(names.includes('create_xlsx'), true)
    assert.equal(names.includes('create_docx'), false)
    assert.equal(names.includes('create_pptx'), false)
    return `${names.length} tools selected (create_xlsx only)`
  })

  function artifactTurn(id, userPrompt, expectedTypes, expectedTools) {
    const { managedArtifactTypes, localFileTargets } = resolveArtifactDeliveryTargets(userPrompt)
    assert.deepEqual([...managedArtifactTypes].sort(), expectedTypes)
    assert.deepEqual(localFileTargets, [])
    const allowed = allowedArtifactTools(userPrompt)
    assert.deepEqual([...allowed].sort(), expectedTools)
    assert.deepEqual(routeForPrompt(userPrompt).names.filter(isFileArtifactTool).sort(), expectedTools)
    const sessionId = id + '-session'
    upsertSession({ id: sessionId, userId, title: userPrompt })
    const job = { id, userId, sessionId, origin: 'chat', userPrompt }
    return {
      execute: (name, args) => executeServerTool({
        name, args, job, allowedArtifactTools: allowed, requiresLocalArtifactDelivery: true,
      }),
      artifacts: () => listTurnArtifacts({ userId, sessionId, turnId: id }),
    }
  }

  const deck = { title: '评审汇报', slides: [{ title: '交付目标', bullets: ['核对需求和验收标准'] }] }
  const outputDir = fs.realpathSync(process.env.YMA_TEST_DEFAULT_OUTPUT_DIR)
  await runCase('C4', 'routing', '“这个别做 PPT”拒绝生成和交付', async () => {
    const turn = artifactTurn('eval-negative', '这个别做 PPT', [], [])
    const before = fs.readdirSync(process.env.ARTIFACT_DIR).sort()
    const result = await turn.execute('create_pptx', deck)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'artifact_tool_not_requested')
    assert.deepEqual(turn.artifacts(), [])
    assert.deepEqual(fs.readdirSync(process.env.ARTIFACT_DIR).sort(), before)
    assert.deepEqual(fs.readdirSync(outputDir), [])
    return result.code
  })

  await runCase('C5', 'routing', '“分别制作一份 PPT 和一份 Word 文档”交付两份文件', async () => {
    const before = fs.readdirSync(outputDir)
    const turn = artifactTurn('eval-multiple', '分别制作一份 PPT 和一份 Word 文档',
      ['docx', 'pptx'], ['create_docx', 'create_pptx'])
    const pptx = await turn.execute('create_pptx', deck)
    const docx = await turn.execute('create_docx', {
      title: '评审报告', paragraphs: [{ text: '验收标准已核对。' }],
    })
    assert.equal(pptx.ok, true, pptx.error)
    assert.equal(docx.ok, true, docx.error)
    const records = turn.artifacts()
    assert.equal(records.length, 2)
    assert.notEqual(pptx.artifactId, docx.artifactId)
    for (const [type, result] of [['pptx', pptx], ['docx', docx]]) {
      assert.equal(result.deliveryStatus, 'delivered')
      const record = records.find(row => row.id === result.artifactId)
      assert.equal(record?.type, type)
      assert.equal(record.filename, result.filename)
      assert.equal(path.extname(record.filename), '.' + type)
      assert.equal(result.path, path.join(outputDir, record.filename))
      const format = type.toUpperCase()
      const bytes = await readCheckedArtifact(format, { fullPath: path.join(process.env.ARTIFACT_DIR, record.filename) })
      assert.ok(fs.readFileSync(result.path).equals(bytes), format + ' delivery mismatch')
    }
    assert.deepEqual(fs.readdirSync(outputDir).sort(), [...before, pptx.filename, docx.filename].sort())
    return 'PPTX + DOCX'
  })

  // ---- Category D: Single-File Red/Green Diff & Rollback ----
  await runCase('D1', 'rollback', '需求文档行级红绿 Diff 与单文件字节级精确撤回', async () => {
    const filePath = path.join(workDir, 'acceptance-spec.md')
    const before = '# 验收标准\n1. 字体统一为思源黑体\n2. 页边距 2.5cm\n'
    const after = '# 验收标准\n1. 字体统一为微软雅黑\n2. 页边距 2.5cm\n3. 页脚带页码\n'
    fs.writeFileSync(filePath, before, 'utf8')
    const snap = recordFileSnapshot({
      userId,
      sessionId: 'eval-sess',
      turnId: 'eval-turn-1',
      toolCallId: 'call-1',
      toolName: 'edit_file',
      filePath,
      beforeContent: Buffer.from(before, 'utf8'),
    })
    fs.writeFileSync(filePath, after, 'utf8')
    const afterBuf = fs.readFileSync(filePath)
    finalizeFileSnapshot({
      userId,
      id: snap.id,
      afterExists: true,
      afterSha256: sha256(afterBuf),
      afterBytes: afterBuf.length,
    })

    const stored = getSnapshotById({ userId, id: snap.id })
    const diff = buildSnapshotDiff(stored)
    assert.equal(diff.binary, false)
    assert.equal(diff.additions, 2)
    assert.equal(diff.deletions, 1)

    const restored = restoreSnapshot({ userId, id: snap.id })
    assert.equal(restored.action, 'restored')
    assert.equal(fs.readFileSync(filePath, 'utf8'), before)
    return `diff +${diff.additions}/−${diff.deletions} -> restored exact bytes`
  })

  await runCase('D2', 'rollback', '用户后续手改冲突保护（409 拒绝覆盖手改内容）', async () => {
    const filePath = path.join(workDir, 'manual-guard.md')
    fs.writeFileSync(filePath, 'v1\n', 'utf8')
    const snap = recordFileSnapshot({
      userId,
      sessionId: 'eval-sess',
      turnId: 'eval-turn-2',
      toolCallId: 'call-2',
      toolName: 'write_file',
      filePath,
      beforeContent: Buffer.from('v1\n', 'utf8'),
    })
    fs.writeFileSync(filePath, 'v2-agent\n', 'utf8')
    const v2Buf = fs.readFileSync(filePath)
    finalizeFileSnapshot({
      userId,
      id: snap.id,
      afterExists: true,
      afterSha256: sha256(v2Buf),
      afterBytes: v2Buf.length,
    })
    // User edits manually afterwards
    fs.writeFileSync(filePath, 'v3-user-manual-edit\n', 'utf8')
    let conflictCode = null
    try {
      restoreSnapshot({ userId, id: snap.id })
    } catch (error) {
      conflictCode = error?.code || null
    }
    assert.equal(conflictCode, 'FILE_SNAPSHOT_CONFLICT')
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'v3-user-manual-edit\n')
    return '409 conflict guard preserved user edit'
  })
} finally {
  process.off('exit', cleanup)
  cleanup()
}

function printScorecard() {
  const passed = results.filter((r) => r.passed).length
  const total = results.length
  const totalMs = results.reduce((sum, r) => sum + r.durationMs, 0)
  const pct = total > 0 ? Math.round((passed / total) * 100) : 0

  console.log('\n=== Gugo Document & Format Workflow Eval Scorecard ===')
  for (const r of results) {
    const mark = r.passed ? 'PASS' : 'FAIL'
    const info = r.passed ? r.detail : `ERROR: ${r.error}`
    console.log(`[${mark}] ${r.id} (${r.category}) ${r.title} [${r.durationMs}ms] — ${info}`)
  }
  console.log(`\nScore: ${passed}/${total} (${pct}%) | Total duration: ${totalMs}ms`)

  console.log('Generation: ' + generated.size + '/4 (' + [...generated].join(', ') + ')')
  const counts = { PASS: 0, SKIP: 0, FAIL: 0 }
  for (const [format, { status, detail }] of visuals) {
    counts[status]++
    console.log('[' + status + '] visual ' + format + ': ' + detail)
  }
  console.log('Visual: ' + counts.PASS + '/3 passed, ' + counts.SKIP + ' skipped, ' + counts.FAIL + ' failed')
  if (passed !== total || total !== 14 || counts.FAIL > 0) process.exitCode = 1
  if (maxVisualSkips === undefined) return

  if (counts.SKIP > Number(maxVisualSkips)) {
    console.error(`Visual: ${counts.SKIP} skipped, limit ${maxVisualSkips}`)
    process.exitCode = 1
  }
  for (const format of ['PDF', 'HTML']) {
    if (visuals.get(format)?.status !== 'PASS') {
      console.error(`Visual: ${format} must PASS`)
      process.exitCode = 1
    }
  }
}

printScorecard()
