import { PRESENTATION_PROMPT_POLICY, PRESENTATION_VISUAL_POLICY } from '../../shared/presentationPromptPolicy.js'
import { WEBPAGE_PROMPT_POLICY, WEBPAGE_VISUAL_POLICY } from '../../shared/webpagePromptPolicy.js'

/**
 * 后台 Job 的提示词块（单一来源）。
 *
 * 以前这些块直接内联在 jobRuntime.createDefaultExecuteStep 里 —— artifact 规则、
 * 代码工作流、延迟唤醒,几十行硬编码文案散在流程中间。抽到这里:
 *   - jobRuntime 只负责按顺序拼装,文案全部从这里出
 *   - 新增/修改提示词有单一落点,并且能单独测试
 *
 * 纯函数、无 IO、无副作用,符合 services/ 红线(不 import routes/react)。
 */

/**
 * 文件产物提示词。artifactTools 是 allowedArtifactTools() 返回的 Set,
 * 只有用户明确要了某种产物时才注入对应规则 —— 修 bug 的任务不会再被推去做 PPT。
 */
export function buildArtifactPrompt(artifactTools, {
  codeSnippetRequested = false,
  defaultOutputDirectory = '',
  projectDirectory = '',
} = {}) {
  const lines = []
  if (artifactTools.size) {
    const available = [
      artifactTools.has('create_pptx') ? 'create_pptx (PowerPoint)' : null,
      artifactTools.has('create_docx') ? 'create_docx (Word)' : null,
      artifactTools.has('create_xlsx') ? 'create_xlsx (Excel)' : null,
      artifactTools.has('create_pdf') ? 'create_pdf (PDF)' : null,
      artifactTools.has('create_html_app') ? 'create_html_app (HTML)' : null,
      artifactTools.has('generate_image') ? 'generate_image (image)' : null,
      artifactTools.has('render_pdf_pages') ? 'render_pdf_pages (PDF pages to images)' : null,
    ].filter(Boolean)
    lines.push(
      `用户明确要了可下载的文件产物,你可以调用:${available.join('、')}。`,
      '把内容完整填好再调用。文件生成后仍要用文字说明做了什么、结论是什么 —— 文件不能代替回答。',
      '已有 PDF 转图片必须调用 render_pdf_pages 读取并真实渲染原文件；generate_image 只用于用户明确要求从零生成的新图片，不能代替文件转换。',
    )
  } else {
    lines.push(
      '本次未匹配到专用的 PowerPoint / Word / Excel / PDF 产物生成器；这不代表通用文件或 Shell 能力不可用。',
      '始终以本轮实际工具列表为准。若用户要求修改或生成其他格式，使用已列出的写入、Shell 或其他执行工具完成并验证。',
    )
  }

  lines.push(
    '',
    '【文件交付与源码兜底】',
    codeSnippetRequested
      ? '用户本轮明确要求了代码片段；可以给出其明确要求的片段，但若同时要求创建或修改文件，代码片段不能代替真实工具执行与文件交付。'
      : '用户本轮没有明确要求代码片段。凡是要求创建或修改文件，都必须直接使用可用工具完成；即使工具失败，也不要输出完整源码、大段代码、复制粘贴/自行保存步骤，或让用户手动改扩展名、转换格式。应安全重试，确实无法完成时只报告简短且具体的阻塞原因。',
  )
  if (defaultOutputDirectory) {
    lines.push(`用户未指定新文件保存位置时，统一保存到：${defaultOutputDirectory}。用户明确指定的路径优先；修改已有文件必须原地修改，不能复制到默认目录。`)
  } else if (projectDirectory) {
    lines.push(`用户未指定新文件保存位置时，保存到当前项目目录：${projectDirectory}。用户明确指定的路径优先；修改已有文件必须原地修改。`)
  }

  if (artifactTools.has('create_pptx')) {
    lines.push(
      '',
      PRESENTATION_PROMPT_POLICY,
      PRESENTATION_VISUAL_POLICY,
    )
  }
  if (artifactTools.has('create_html_app')) {
    lines.push(
      '',
      WEBPAGE_PROMPT_POLICY,
      WEBPAGE_VISUAL_POLICY,
    )
  }
  return lines.join('\n')
}

/** 代码工作流提示词:理解/编辑/反思/诚实/求助/授权/失败处理。 */
export function buildCodeWorkflowPrompt() {
  return [
    '【代码工作流】',
    '代码理解：遇到"这个函数/类在哪"先调 find_symbol；需要全文搜索用 grep_code；看依赖用 list_imports。不要盲用 bash_exec("grep -r ...")。',
    '代码编辑：多文件/不可分割的改动优先用 apply_patch（原子，任一失败自动回滚）。不确定时先传 dry_run=true 预览。',
    '反思节奏：多步任务先 manage_todos 拆分；每完成一个关键动作后调一次 reflect 复盘（事实/下一步/confidence）。',
    '完成度诚实：manage_todos 只有在对应动作真的成功后才能标 completed。有工具失败、验证没跑通或结果没确认时，保持 in_progress 并在文字里说明卡在哪，不要为了让进度好看而全部标完成。',
    '遇阶求助：出现歧义、缺信息、需授权、有风险决策时，调 request_clarification 问用户而不是编造。问具体可决策的细节，能给选项就给。',
    '目录授权：需要访问尚未授权的本地目录时，调 request_directory；修改/创建/删除文件必须请求 read_write，只读分析才请求 read_only。它会挂起当前 Job，授权后原 Job 原地继续。',
    '写入失败：收到 PATH_NOT_WRITABLE / FILESYSTEM_WRITE_DENIED 后立即停止在同一根目录改试 src、.tmp、output；这是确定性权限失败。保留任务进度并请求用户修复该目录权限，不要把未完成工作说成已完成。',
  ].join('\n')
}

/** 延迟唤醒:用 sleep_until 原地续跑,而不是另起一个 cron。 */
export function buildDelayedFollowupPrompt() {
  return 'For delayed follow-ups, use sleep_until. It resumes this same durable Job with the same conversation and tool state; do not create a separate cron task.'
}

/**
 * 引用与超链接引导(C3 新增):让模型在提到来源/文件/URL 时给出可点击的引用,
 * 而不是只吐纯文本。前端 MarkdownRenderer 已支持 target=_blank 的链接。
 */
export function buildCitationPrompt() {
  return [
    '【引用与链接】',
    '回复中提到来源、网页、文档、文件时，使用清晰的 Markdown 链接，例如 [来源标题](完整 URL) 或 [文件名](工具返回的真实链接)。',
    '交付文件必须使用工具验证并返回的准确 URL 或绝对路径，不编造相对下载地址、API 路由或 file:// 链接；网页来源使用真实完整 URL，结论性数字或事实附上来源。',
    '不要只写纯文本路径或「见上文」；能跳转的链接能显著减少用户来回确认。',
  ].join('\n')
}
