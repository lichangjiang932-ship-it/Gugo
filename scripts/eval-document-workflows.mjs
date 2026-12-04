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
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-doc-eval-'))
const workDir = path.join(tmpRoot, 'workspace')
const dataDir = path.join(tmpRoot, 'data')
fs.mkdirSync(workDir, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

process.env.APP_DATA_DIR = dataDir
process.env.WORKSPACE_FS_ENABLED = '1'
process.env.GUGO_USER_DATA_DIR = dataDir

const { getDb } = await import('../server/db.js')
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
const {
  finalizeFileSnapshot,
  getSnapshotById,
  recordFileSnapshot,
  restoreSnapshot,
} = await import('../server/services/fileSnapshotStore.js')
const { buildSnapshotDiff } = await import('../server/services/fileSnapshotDiff.js')

const db = getDb()
const userId = 'eval-doc-user'
const initNow = Date.now()
db.prepare('INSERT OR IGNORE INTO users (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)')
  .run(userId, 'eval@local', initNow, initNow)
grantLocalPath({ userId, rootPath: workDir, accessMode: 'read_write', scope: 'persistent' })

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

try {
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
      query: `请把 @${docxPath} 转成标准格式`,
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
    assert.ok(out?.fullPath && fs.existsSync(out.fullPath))
    const bytes = fs.readFileSync(out.fullPath)
    assert.equal(bytes.subarray(0, 2).toString('utf8'), 'PK')
    return `${bytes.length} B valid OOXML`
  })

  await runCase('B2', 'document', 'PDF 需求文档生成 + 内置 pdfjs 视觉渲染自检', async () => {
    const out = await createPdf({
      title: '格式转换验收单',
      blocks: [
        { type: 'heading', level: 1, text: 'Format Conversion Checklist' },
        { type: 'paragraph', text: 'Verify margins, typography, and table alignment before delivery.' },
        { type: 'bullets', items: ['No clipped text', 'Consistent heading hierarchy', 'Valid embedded fonts'] },
      ],
      userId,
    })
    assert.ok(out?.fullPath && fs.existsSync(out.fullPath))
    const rendered = await renderPdfBytesPageToPng({ bytes: fs.readFileSync(out.fullPath), page: 1, dpi: 96 })
    assert.equal(rendered.buffer.subarray(0, 4).toString('hex'), '89504e47')
    return `page 1/${rendered.totalPages} -> ${rendered.width}x${rendered.height} PNG`
  })

  await runCase('B3', 'document', 'PPTX 汇报稿生成 + 本机原生视觉渲染自检', async () => {
    const out = await createPptx({
      title: '季度文档自动化汇报',
      subtitle: '格式治理与效率提升',
      slides: [
        { title: '核心目标', bullets: ['统一需求模板', '自动化格式转换', '视觉自检零返工'] },
        { title: '交付里程碑', bullets: ['阶段一：上下文预注入', '阶段二：红绿 Diff 审阅', '阶段三：评测闭环'] },
      ],
      userId,
    })
    assert.ok(out?.fullPath && fs.existsSync(out.fullPath))
    const caps = await detectVisualRenderers()
    if (!caps.pptxAvailable) {
      return `generated ${fs.statSync(out.fullPath).size} B (no local PPT renderer)`
    }
    const rendered = await renderPptxPageToPng({ inputPath: out.fullPath, page: 1, width: 960 })
    assert.equal(rendered.buffer.subarray(0, 4).toString('hex'), '89504e47')
    return `${rendered.renderer} -> ${rendered.width}x${rendered.height} PNG`
  })

  await runCase('B4', 'document', 'XLSX 需求台账生成 + HTML 报告无头浏览器截图', async () => {
    const xlsx = await createXlsx({
      title: '需求台账',
      sheets: [{
        name: '需求清单',
        columns: [{ header: '编号', width: 12 }, { header: '需求名称', width: 28 }, { header: '状态', width: 12 }],
        rows: [['REQ-01', '格式一键转 PDF', '已完成'], ['REQ-02', '单文件 Diff 撤回', '已完成']],
      }],
      userId,
    })
    assert.ok(xlsx?.fullPath && fs.existsSync(xlsx.fullPath))
    assert.equal(fs.readFileSync(xlsx.fullPath).subarray(0, 2).toString('utf8'), 'PK')

    const htmlPath = path.join(workDir, 'summary-report.html')
    fs.writeFileSync(htmlPath, '<!doctype html><html><body style="font-family:sans-serif;padding:24px"><h1>Document QA Report</h1><p>All checks passed.</p></body></html>', 'utf8')
    const caps = await detectVisualRenderers()
    if (!caps.htmlAvailable) return 'XLSX OK (no headless browser)'
    const shot = await renderHtmlFileToPng({ inputPath: htmlPath, width: 960, height: 540 })
    assert.equal(shot.buffer.subarray(0, 4).toString('hex'), '89504e47')
    return `XLSX OK + ${shot.renderer} ${shot.width}x${shot.height} PNG`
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
  // Print clean scorecard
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

  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
  if (passed !== total) process.exit(1)
}
