import { isFileArtifactTool } from '../artifactIntent.js'
import { VERIFICATION_TOOLS } from '../toolLoopHeuristics.js'
const TOOL_SEARCH_BILINGUAL_ALIASES = Object.freeze([
  ['pdf', ['pdf', '文档', '合并', '拆分', '水印', '加密']],
  ['pptx', ['ppt', 'pptx', '幻灯片', '演示', '演示文稿', 'presentation', 'deck', '课件']],
  ['docx', ['word', 'docx', '文档']],
  ['xlsx', ['excel', 'xlsx', '表格', '电子表格', 'workbook']],
  ['browser', ['browser', '浏览器', '网页', '点击', '截图', 'screenshot']],
  ['screenshot', ['screenshot', '截图', '截屏', 'capture']],
  ['find_files', ['glob', 'find', 'files', '查找文件', '找文件', '搜索文件']],
  ['grep_code', ['grep', 'search', '搜索代码', '查找代码', '全文搜索']],
  ['write_file', ['write', 'create file', '写文件', '创建文件', '保存文件']],
  ['edit_file', ['edit', 'patch', '修改文件', '编辑文件', '打补丁']],
  ['apply_patch', ['patch', 'diff', '补丁', '批量修改']],
  ['bash_exec', ['shell', 'bash', 'cmd', 'command', '终端', '命令行', '执行命令']],
  ['image', ['image', 'img', '图片', '图像', '画图', '生图']],
  ['web_search', ['web', 'internet', '联网', '上网', '网页搜索', '搜索']],
  ['fetch_url', ['fetch', 'url', 'http', '抓取网页', '打开链接', '读取网页']],
  ['manage_todos', ['todo', 'todos', 'checklist', 'plan', '待办', '任务清单', '计划']],
  ['agent', ['subagent', 'delegate', 'parallel', '子代理', '分派', '并行']],
  ['preview', ['preview', '预览', '实时预览']],
  ['mail', ['mail', 'email', '邮件', '邮箱', '发邮件']],
  ['slack', ['slack', '消息', '频道']],
  ['notion', ['notion', '笔记', '知识库']],
  ['github', ['github', 'pr', 'issue', '仓库']],
  ['jira', ['jira', '工单', '需求']],
  ['calendar', ['calendar', '日历', '日程']],
  ['docker', ['docker', 'container', '容器']],
  ['lsp', ['lsp', 'definition', 'references', '跳转定义', '符号']],
  ['rewind_files', ['rewind', 'undo', 'rollback', '回滚', '撤销修改']],
  ['archive', ['zip', 'tar', 'gzip', 'archive', '压缩', '解压']],
  ['git', ['git', 'commit', 'diff', 'branch', '提交', '分支']],
  ['media', ['video', 'audio', 'ffmpeg', '视频', '音频', '媒体']],
  ['inspect_visual_artifact', ['visual', 'render', 'screenshot', 'preview', 'slide', 'layout', '视觉', '渲染', '预览图', '排版检查', '看图']],
])

function extractToolSearchTerms(normalizedQuery) {
  const terms = new Set(normalizedQuery.match(/[\p{L}\p{N}_-]+/gu) || [])
  for (const run of normalizedQuery.match(/\p{Script=Han}{2,}/gu) || []) {
    for (let index = 0; index < run.length - 1; index += 1) {
      terms.add(run.slice(index, index + 2))
    }
  }
  for (const [canonical, triggers] of TOOL_SEARCH_BILINGUAL_ALIASES) {
    if (triggers.some((trigger) => normalizedQuery.includes(trigger))) {
      terms.add(canonical)
      for (const token of canonical.split('_')) {
        if (token.length >= 2) terms.add(token)
      }
    }
  }
  return [...terms]
}

export function toolSearchScore(spec, query) {
  const name = String(spec?.function?.name || '').trim().toLowerCase()
  const description = String(spec?.function?.description || '').trim().toLowerCase()
  const normalizedQuery = String(query || '').trim().toLowerCase()
  if (!name || !normalizedQuery) return 0
  if (normalizedQuery.startsWith('select:')) {
    const selected = normalizedQuery.slice('select:'.length).split(/[\s,]+/u).filter(Boolean)
    return selected.includes(name) ? 200 : 0
  }
  const compactQuery = normalizedQuery.replace(/[\s-]+/gu, '_')
  let score = name === compactQuery ? 100 : name.includes(compactQuery) ? 50 : 0
  const terms = extractToolSearchTerms(normalizedQuery)
  for (const term of terms) {
    if (term.length < 2) continue
    if (name.includes(term)) score += 12
    else if (description.includes(term)) score += 3
  }
  return score
}

export function activateSearchedTools(s, outcome, executedCall) {
  if (executedCall?.name !== 'search_tools' || outcome.result?.ok !== true) return
  const { isCommandExecutionTool, toolNameFromSpec } = s.d
  const query = String(executedCall.args?.query || '').trim()
  const limit = Math.max(1, Math.min(20, Math.floor(Number(executedCall.args?.limit) || 8)))
  const activeNames = new Set(s.activeToolSpecs.map(toolNameFromSpec).filter(Boolean))
  const matches = s.eligibleFallbackToolSpecs
    .map((spec) => ({ spec, name: toolNameFromSpec(spec), score: toolSearchScore(spec, query) }))
    .filter(({ name, score }) => name && name !== 'search_tools' && score > 0
      && (!isFileArtifactTool(name) || s.authorizedArtifactTools.has(name)))
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name, 'en'))
    .slice(0, limit)
  const activated = []
  for (const { spec, name } of matches) {
    if (activeNames.has(name)) continue
    s.activeToolSpecs.push(spec)
    activeNames.add(name)
    activated.push(name)
    s.dynamicallyMountedToolNames.add(name)
  }
  outcome.result = {
    ok: true,
    query,
    matches: matches.map(({ spec, name }) => ({
      name,
      description: String(spec?.function?.description || '').trim().slice(0, 500),
      activated: activeNames.has(name),
    })),
    activatedToolNames: activated,
  }
  if (!activated.length) return
  // Keep the leading [RUNTIME CAPABILITIES] prefix immutable mid-turn so prompt
  // KV cache survives search_tools activations; the tail system notice below
  // discloses the newly activated tools without invalidating prior history.
  s.availableVerificationToolNames = s.activeToolSpecs.map(toolNameFromSpec)
    .filter((name) => VERIFICATION_TOOLS.has(name) || isCommandExecutionTool(name))
  s.iteration.deferredPostBatchMessages.push({
    role: 'system',
    content: `[AUTHORIZED TOOL SEARCH RESULT] The host activated these already-authorized tools for the next response: ${activated.join(', ')}. Use only the supplied schemas and continue the original task; activation does not grant approval for execution.`,
  })
}
