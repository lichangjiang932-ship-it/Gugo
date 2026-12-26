import { unionDisclosedToolNames } from '../../utils/disclosedToolNames.js'
import { isFileArtifactTool } from '../artifactIntent.js'
import { DYNAMIC_EXECUTION_TOOL_NAMES, VERIFICATION_TOOLS } from './heuristics/constants.js'
import { isCommandExecutionTool, toolNameFromSpec } from './heuristics/htmlArtifactInput.js'
import { getBuiltinSpec, getDynamicTool, getDynamicToolSpecRegistrationId, matchesDynamicToolRegistration } from '../../utils/toolSchemaCatalog.js'
import { isToolVisibleInPermissionMode } from '../../utils/approvalPolicy.js'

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

// Generic aliases help recall; only action + object cues outrank shared
// words like "file", "command", and "project". These never add eligibility.
const TOOL_SEARCH_PRECISE_CUES = new Map([
  ['list_directory', /(?:列出|列一下|查看)[^。！？!?\n]{0,24}(?:目录|文件夹)|\b(?:list|show)\b[^.!?\n]{0,32}\b(?:folders?|directories)\b/u],
  ['edit_file', /\b(?:replace|edit|substitute)\b[^.!?\n]{0,40}\b(?:inside|within|in)\b[^.!?\n]{0,26}\bfile\b|(?:替换|编辑)[^。！？!?\n]{0,20}(?:文件中的|文本片段|指定字符串)/u],
  ['run_project_check', /(?:运行|执行)[^。！？!?\n]{0,14}(?:项目|仓库)[^。！？!?\n]{0,20}(?:构建|测试|lint)|\b(?:run|execute)\b[^.!?\n]{0,24}\b(?:project|repository)\b[^.!?\n]{0,20}\b(?:lint|tests?|build)\b/u],
  ['bash_background', /\b(?:start|launch|run)\b[^.!?\n]{0,48}\b(?:background|detached)\b|(?:后台(?:启动|运行|执行)|(?:启动|运行|执行)[^。！？!?\n]{0,24}(?:放到后台|在后台))/u],
  ['process_kill', /\b(?:stop|kill|terminate)\b[^.!?\n]{0,40}\b(?:process|background job)\b|(?:终止|停止|结束)[^。！？!?\n]{0,24}(?:进程|后台任务)/u],
  ['set_deliverables', /\b(?:choose|select|set|mark)\b[^.!?\n]{0,48}\b(?:deliver|delivered|deliverables?)\b|(?:选择|指定|标记)[^。！？!?\n]{0,24}(?:交付物|最终交付|要交付)/u],
  ['request_clarification', /(?:信息不足|缺少信息|向用户(?:提问|澄清)|(?:询问|请)[^。！？!?\n]{0,12}用户[^。！？!?\n]{0,12}(?:确认|澄清))|\b(?:request clarification|ask the user to clarify|ask for clarification)\b/u],
])

function extractToolSearchTerms(normalizedQuery) {
  const terms = new Set(normalizedQuery.match(/[\p{L}\p{N}_-]+/gu) || [])
  for (const run of normalizedQuery.match(/\p{Script=Han}{2,}/gu) || []) {
    for (let index = 0; index < run.length - 1; index += 1) terms.add(run.slice(index, index + 2))
  }
  for (const [canonical, triggers] of TOOL_SEARCH_BILINGUAL_ALIASES) {
    if (!triggers.some((trigger) => normalizedQuery.includes(trigger))) continue
    terms.add(canonical)
    for (const token of canonical.split('_')) if (token.length >= 2) terms.add(token)
  }
  return [...terms]
}

const SEARCH_CANDIDATE_DESCRIPTION_CHARS = 100

function searchCandidateDescription(spec) {
  // Third-party descriptions are data, not lines of runtime instructions.
  return String(spec?.function?.description || '').slice(0, 500)
    .replace(/[\p{Cc}\p{Cf}<>`]/gu, ' ').replace(/\s+/gu, ' ').trim()
    .slice(0, SEARCH_CANDIDATE_DESCRIPTION_CHARS)
}

function prepareToolSearchQuery(query) {
  const normalized = String(query || '').trim().toLowerCase()
  if (!normalized) return null
  if (normalized.startsWith('select:')) {
    return { selectedNames: new Set(normalized.slice(7).split(/[\s,]+/u).filter(Boolean)) }
  }
  return {
    compact: normalized.replace(/[\s-]+/gu, '_'),
    words: ` ${normalized.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `,
    terms: extractToolSearchTerms(normalized),
    preciseNames: new Set([...TOOL_SEARCH_PRECISE_CUES].filter(([, cue]) => cue.test(normalized)).map(([name]) => name)),
  }
}

function scorePreparedToolSearch(spec, prepared) {
  const name = String(spec?.function?.name || '').trim().toLowerCase()
  if (!name || !prepared) return 0
  if (prepared.selectedNames) return prepared.selectedNames.has(name) ? 200 : 0
  const description = String(spec?.function?.description || '').trim().toLowerCase()
  let score = name === prepared.compact ? 100 : name.includes(prepared.compact) ? 50 : 0
  if (name.includes('_') && prepared.words.includes(` ${name.replaceAll('_', ' ')} `)) score += 36
  if (prepared.preciseNames.has(name)) score += 48
  for (const term of prepared.terms) {
    if (term.length < 2) continue
    if (name.includes(term)) score += 12
    else if (description.includes(term)) score += 3
  }
  return score
}

export function toolSearchScore(spec, query) {
  return scorePreparedToolSearch(spec, prepareToolSearchQuery(query))
}

export function canMountDeferredTool(s, spec) {
  const name = toolNameFromSpec(spec)
  if (!name || s.explicitToolFree || s.disabledToolValidationError?.(name)) return false
  if (!isToolVisibleInPermissionMode(name, s.approvalMode)) return false
  if (isFileArtifactTool(name) && !s.authorizedArtifactTools.has(name)) return false
  const registration = getDynamicToolSpecRegistrationId(spec)
  const scope = { userId: s.job?.userId || null }
  if (registration) {
    return s.approvalMode !== 'plan' && matchesDynamicToolRegistration(name, registration, scope)
  }
  // The host projects static connector schemas even when their executor is registered.
  const dynamic = getDynamicTool(name, scope)
  return !dynamic || (dynamic.origin === 'connector' && !getBuiltinSpec(name))
}

export function canRestoreDeferredTool(s, spec) {
  if (!canMountDeferredTool(s, spec)) return false
  if (!s.restoredState) return true
  // The host checks implementation revisions for the selected catalog. A deferred
  // registration must also match the schema mounted before the checkpoint.
  const registrations = s.restoredState.completionGuards?.mountedToolRegistrationIds
  const name = toolNameFromSpec(spec)
  const expected = registrations && Object.hasOwn(registrations, name) ? registrations[name] : null
  // Legacy name-only checkpoints can restore static tools. Dynamic tools need discovery.
  return getDynamicToolSpecRegistrationId(spec) === expected
}

// The compact chat selection predicts relevance. Only the current turn's
// projected catalog can supply a missing schema, including any restrictions.
export function deferredBuiltinSpec(s, name) {
  if (s.explicitToolFree || s.activeToolSpecs.some(spec => toolNameFromSpec(spec) === name)) return null
  const executionTool = DYNAMIC_EXECUTION_TOOL_NAMES.has(name)
  if (!executionTool && !VERIFICATION_TOOLS.has(name)) return null
  const executionRecovery = executionTool && s.capabilityMode === 'execute' && s.approvalMode === 'bypass'
  const compactChat = s.job?.origin === 'chat'
    && s.activeToolSpecs.some(spec => toolNameFromSpec(spec) === 'search_tools')
  if (!executionRecovery && !compactChat) return null
  const spec = s.eligibleFallbackToolSpecs.find(candidate => candidate?.function?.name === name)
  if (!canMountDeferredTool(s, spec)) return null
  if (getDynamicToolSpecRegistrationId(spec)) return null
  const builtin = getBuiltinSpec(name)
  if (!builtin) return null
  if ((s.intentMode === 'answer' || !s.enforceExecutionIntent) && builtin.metadata.category !== 'read') return null
  return spec
}

function mountTools(s, specs) {
  const activeNames = new Set(s.activeToolSpecs.map(toolNameFromSpec))
  const activated = []
  for (const spec of specs) {
    const name = toolNameFromSpec(spec)
    if (activeNames.has(name)) continue
    s.activeToolSpecs.push(spec)
    activeNames.add(name)
    activated.push(name)
    s.dynamicallyMountedToolNames.add(name)
  }
  if (activated.length) {
    s.availableVerificationToolNames = s.activeToolSpecs.map(toolNameFromSpec)
      .filter(name => VERIFICATION_TOOLS.has(name) || isCommandExecutionTool(name))
  }
  return { activeNames, activated }
}

export function mountCalledBuiltin(s, spec) {
  const { activated } = mountTools(s, [spec])
  if (activated.length) s.iteration.deferredPostBatchMessages.push({
    role: 'system',
    content: `[DYNAMIC TOOL CAPABILITIES MOUNTED] Additional authorized tools are now available: ${activated.join(', ')}.`,
  })
}

export function activateSearchedTools(s, outcome, executedCall) {
  if (executedCall?.name !== 'search_tools' || outcome.result?.ok !== true) return
  const query = String(executedCall.args?.query || '').trim()
  const preparedQuery = prepareToolSearchQuery(query)
  const limit = Math.max(1, Math.min(20, Math.floor(Number(executedCall.args?.limit) || 8)))
  const ranked = s.eligibleFallbackToolSpecs
    .map((spec) => ({ spec, name: toolNameFromSpec(spec), score: scorePreparedToolSearch(spec, preparedQuery) }))
    .filter(({ spec, name, score }) => name !== 'search_tools' && score > 0 && canMountDeferredTool(s, spec))
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name, 'en'))
  let matches = ranked.slice(0, limit)
  // A fuzzy lookup reveals at most one new eligible schema. Do not get stuck
  // selecting the same best hit if it is already active; a literal tool name
  // and select: remain deliberate selections, never implicit alternatives.
  const offered = new Set(s.activeToolSpecs.map(toolNameFromSpec))
  const literal = ranked.find(({ name }) => name.toLowerCase() === query.toLowerCase())
  const next = literal || ranked.find(({ name }) => !offered.has(name))
  const toMount = preparedQuery?.selectedNames ? matches : next ? [next] : []
  if (!preparedQuery?.selectedNames && next && !matches.includes(next)) {
    // Keep the actually activated tool visible even at limit=1.
    matches = [...matches.slice(0, limit - 1), next]
  }
  const { activeNames, activated } = mountTools(s, toMount.map(({ spec }) => spec))
  const hasUnactivatedMatches = ranked.some(({ name }) => !activeNames.has(name))
  const hint = hasUnactivatedMatches
    ? 'Repeat fuzzy lookup for the next match, or use "select:<exact_tool_name>". Loading does not authorize execution.'
    : !activated.length && matches.length
      ? 'No new capability was mounted. These matching tools are already offered: '
        + matches.map(({ name }) => name).join(', ')
        + '. Use the relevant tool by its exact name instead of searching for it again. Execution approval requirements still apply.'
      : null
  outcome.result = {
    ok: true, query,
    matches: matches.map(({ spec, name }) => ({
      name, description: searchCandidateDescription(spec), activated: activeNames.has(name),
    })),
    activatedToolNames: activated,
    ...(hint ? { hint } : {}),
  }
  if (!activated.length) return
  s.iteration.deferredPostBatchMessages.push({
    role: 'system',
    content: `[AUTHORIZED TOOL SEARCH RESULT] The host activated these already-authorized tools for the next response: ${activated.join(', ')}. Use only the supplied schemas and continue the original task; activation does not grant approval for execution.`,
  })
}

const recordedDisclosuresByRuntime = new WeakMap()

/** A cache hint for the schemas being offered, never an authorization receipt. */
export function recordDisclosedDynamicTools(s) {
  const userId = s.job?.userId
  const sessionId = s.job?.sessionId
  const store = s.context?.runtime?.sessionToolDisclosures
  if (!store || !userId || !sessionId) return
  const names = [...(s.dynamicallyMountedToolNames || [])].map(String)
    .filter((name) => name && !isFileArtifactTool(name))
  const recorded = recordedDisclosuresByRuntime.get(s) || new Set()
  if (!names.some((name) => !recorded.has(name))) return
  const written = store.write({
    userId,
    sessionId,
    names: unionDisclosedToolNames({
      disclosed: store.read({ userId, sessionId }), selected: names,
    }),
  })
  for (const name of written) recorded.add(name)
  recordedDisclosuresByRuntime.set(s, recorded)
}
