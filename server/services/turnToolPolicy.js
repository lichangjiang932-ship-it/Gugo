import { artifactInstructionText } from '../../shared/artifactIntentSupport.js'
import { classifySingleFileHtmlIntent } from '../../shared/singleFileHtmlIntent.js'
import { isToolFreeResponseRequest } from '../../shared/toolFreeResponseIntent.js'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../utils/toolSchemaMetadata.js'
import { normalizeNames } from './turnToolsConfig.js'

export const HTML_VERIFICATION_TOOLS = new Set([
  'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_press',
  'browser_select', 'browser_wait', 'browser_console', 'browser_screenshot',
  'preview_start_server', 'preview_stop_server', 'preview_navigate', 'preview_click',
  'preview_type', 'preview_inspect_dom', 'preview_get_console_logs', 'preview_screenshot',
])

const HTML_TARGET = /(?:网页|网站|小游戏|交互页面|浏览器游戏|交互动画)|\b(?:html?|webpage|website|canvas|webgl|three\.js|vite|react|vue|browser game)\b/iu
const HTML_ACTION = /(?:做|创建|制作|生成|开发|实现|修改|编辑|调整|优化|修复|测试|验证|调试|预览|打开)|\b(?:build|make|create|generate|edit|fix|test|verify|preview|open|implement|update)\b/iu
const DISCUSSION = /(?:如何|怎样|怎么|为何|为什么)|^(?:请|仅|只|帮我)*(?:解释|说明|讲解|分析|教我)|^(?:please\s+)?(?:explain|describe|summarize|how|what|why|show me how)\b/iu
const PROHIBITED = /(?:不要|无需|禁止|不用|别)(?:再)?\s*(?:打开|创建|生成|修改|运行|测试|验证|预览)|\b(?:do not|don't|never)\s+(?:open|create|build|edit|run|test|verify|preview)\b/iu

export function needsHtmlVerification(text) {
  const instruction = artifactInstructionText(text)
  if (!HTML_TARGET.test(instruction) || isToolFreeResponseRequest(instruction)) return false
  // A discussion and a separate, affirmative page edit can share a turn.
  return instruction.split(/[。！？!?；;\n]|\.(?=\s)/u).some(part => {
    const order = part.trim()
    if (!HTML_TARGET.test(order) || PROHIBITED.test(order)) return false
    const intent = classifySingleFileHtmlIntent(order)
    if (intent === 'create') return true
    if (intent === 'response' || DISCUSSION.test(order)) return false
    if (/(?:讲解|介绍|关于)|\b(?:about|explaining)\b/iu.test(order)
      && /(?:演示文稿|文档|幻灯片)|\b(?:pptx?|docx?|pdf|presentation)\b/iu.test(order)) return false
    return HTML_ACTION.test(order)
  })
}

export const LOCAL_TASK_TOOL_NAMES = new Set([
  'list_directory', 'read_file', 'read_artifact_source', ...BUILTIN_FILE_EDIT_TOOL_NAMES,
  'bash_exec', 'run_command', 'bash_background', 'process_list', 'process_kill',
  'grep_code', 'find_symbol', 'list_imports', 'lsp', 'run_code', 'run_project_check', 'run_test', 'docker_exec',
  'git_status', 'git_diff', 'git_log', 'git_blame', 'git_write', 'git_commit', 'git_push', 'git_rollback',
  'request_directory', 'file_download', 'rewind_files', 'set_deliverables',
  'load_skill', 'manage_todos', 'request_clarification', 'reflect', 'Agent', 'sleep_until',
  'create_pptx', 'create_docx', 'create_xlsx', 'create_pdf', 'create_html_app', 'render_pdf_pages', 'inspect_visual_artifact',
  'generate_image', 'image_info', 'image_transform', 'media_probe', 'media_transform',
  'pdf_info', 'pdf_text', 'pdf_transform', 'archive_create', 'archive_list', 'archive_extract',
  'batch_rename', 'file_hash_manifest',
])

export const ARTIFACT_KIND_TOOLS = {
  html: new Set(['create_html_app', 'generate_image', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  presentation: new Set(['create_pptx', 'generate_image', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  document: new Set(['create_docx', 'generate_image', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  spreadsheet: new Set(['create_xlsx']),
  pdf: new Set(['create_pdf', 'render_pdf_pages', 'pdf_info', 'pdf_text', 'pdf_transform', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  image: new Set(['generate_image', 'render_pdf_pages', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  media: new Set(['media_probe', 'media_transform', 'image_info', 'image_transform']),
  archive: new Set(['archive_create', 'archive_list', 'archive_extract', 'batch_rename', 'file_hash_manifest']),
}

export const CONNECTOR_PROVIDERS = [
  'microsoft_teams', 'google_calendar', 'google_sheets', 'google_drive', 'connected_app',
  'qq_mail', 'salesforce', 'confluence', 'dropbox', 'onedrive', 'todoist', 'zendesk',
  'hubspot', 'airtable', 'clickup', 'gitlab', 'github', 'notion', 'slack', 'discord',
  'linear', 'trello', 'asana', 'monday', 'jira', 'mail',
]

export const PROVIDER_ALIASES = new Map([
  ['microsoft_teams', ['microsoft teams', 'ms teams', '微软 teams']],
  ['google_calendar', ['google calendar', '谷歌日历']],
  ['google_sheets', ['google sheets', '谷歌表格']],
  ['google_drive', ['google drive', '谷歌云端硬盘', '谷歌云盘']],
  ['qq_mail', ['qq mail', 'qq email', 'qq 邮箱', 'qq邮箱']],
  ['connected_app', ['connected app', '已连接应用', '连接的应用']],
  ...['salesforce', 'confluence', 'dropbox', 'onedrive', 'todoist', 'zendesk', 'hubspot',
    'airtable', 'clickup', 'gitlab', 'github', 'slack', 'discord', 'trello', 'asana',
    'jira'].map((provider) => [provider, [provider]]),
  ['notion', ['notion page', 'notion workspace', 'notion database', 'notion 页面', 'notion 工作区']],
  ['linear', ['linear.app', 'linear issue', 'linear ticket', 'linear task', 'linear 工单', 'linear 任务']],
  ['monday', ['monday.com', 'monday board', 'monday item', 'monday 看板', 'monday 任务']],
])

export function connectorProvider(name) {
  return CONNECTOR_PROVIDERS.find((provider) => name === provider || name.startsWith(`${provider}_`)) || null
}

export function historicalToolNames(messages) {
  const names = new Set()
  const addCalls = (calls) => {
    for (const call of Array.isArray(calls) ? calls : []) {
      const name = String(call?.function?.name || call?.name || '').trim()
      if (name) names.add(name)
    }
  }
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'tool' && message?.name) names.add(String(message.name))
    addCalls(message?.tool_calls)
    addCalls(message?.toolCalls)
    addCalls(message?.modelContext?.toolCalls)
  }
  return names
}

function includesAny(text, values) {
  return values.some((value) => text.includes(value))
}

/**
 * Progressive tool disclosure for real chat turns. The policy only controls
 * model-visible schemas; execution still uses the canonical registry and its
 * approval/risk metadata. Calls without intent context retain the legacy full
 * catalog so catalog/configuration consumers remain compatible.
 */
export function resolveTurnToolPolicy({ prompt = '', messages = [], skillIds = [] } = {}) {
  const text = String(prompt || '').trim().toLowerCase()
  const skills = normalizeNames(skillIds, 32).map((value) => value.toLowerCase())
  const used = historicalToolNames(messages)
  const hasIntentContext = Boolean(text || skills.length || (Array.isArray(messages) && messages.length))
  if (!hasIntentContext) {
    return {
      legacyFullCatalog: true,
      localTask: false,
      includeWeb: true,
      includeBrowser: true,
      includeMcp: true,
      explicitMcp: true,
      includeAllConnectors: true,
      includeRuntimePlugins: true,
      connectorProviders: new Set(CONNECTOR_PROVIDERS),
      historicalTools: used,
    }
  }

  const localTask = /(?:网页|网站|页面|幻灯片|演示文稿|文档|表格|工作簿|图片|图像|视频|音频|压缩包|文件|目录|文件夹|项目|代码|源码)/i.test(text)
    || /\b(?:website|webpage|landing page|html|css|javascript|typescript|react|vue|frontend|pptx?|powerpoint|slides?|docx?|word document|xlsx?|spreadsheet|pdf|image|video|audio|archive|zip|file|folder|directory|project|codebase|source code)\b/i.test(text)
    || [...used].some((name) => LOCAL_TASK_TOOL_NAMES.has(name))
  const connectorSkill = skills.some((skill) => /connector/.test(skill))
  const mcpSkill = skills.some((skill) => /mcp/.test(skill))
  const browserSkill = skills.some((skill) => /browser|playwright/.test(skill))
  const webSkill = skills.some((skill) => /web-search|web_search/.test(skill))
  const genericRemote = connectorSkill || /(?:连接器|已连接应用|连接的应用)/i.test(text)
    || /\b(?:connector|connected apps?)\b/i.test(text)
  const explicitMcp = mcpSkill || /(?:模型上下文协议)/i.test(text) || /\bmcp\b/i.test(text)
  const includeMcp = explicitMcp
    || [...used].some((name) => name.startsWith('mcp__'))
  const includeBrowser = browserSkill
    || /(?:浏览器|打开.{0,20}(?:网页|网站|链接)|访问.{0,20}(?:网页|网站|链接)|点击.{0,20}(?:页面|按钮)|(?:填写|填入).{0,20}(?:表单|网页)|(?:上传|选择).{0,30}(?:文件|附件).{0,30}(?:网页|网站|表单)|(?:文件|附件).{0,30}(?:上传|选择).{0,30}(?:网页|网站|表单)|(?:网页|网站|表单).{0,30}(?:上传|选择).{0,30}(?:文件|附件)|网页截图)/i.test(text)
    || /\b(?:browser|navigate|open (?:the )?(?:site|website|url|link)|click (?:the )?(?:page|button)|fill (?:the )?(?:form|page)|upload (?:a |the )?(?:file|attachment)(?: to (?:the )?(?:site|website|form|page))?|page screenshot)\b/i.test(text)
    || [...used].some((name) => name.startsWith('browser_'))
  const includeWeb = webSkill
    || /https?:\/\//i.test(text)
    || /(?:联网|网络)\s*(?:搜索|查找|调研)/i.test(text)
    || /(?:搜索|查找|调研).{0,12}(?:网络|网上|互联网|在线资料)|(?:网络|网上|互联网).{0,12}(?:搜索|查找|调研)/i.test(text)
    || /\b(?:web search|search (?:the )?(?:web|internet|online)|research online|fetch (?:the )?(?:url|page))\b/i.test(text)
    || used.has('web_search') || used.has('fetch_url')

  const connectorProviders = new Set()
  if (genericRemote) CONNECTOR_PROVIDERS.forEach((provider) => connectorProviders.add(provider))
  for (const [provider, aliases] of PROVIDER_ALIASES) {
    if (includesAny(text, aliases)) connectorProviders.add(provider)
  }
  if (/(?:发送|查看|读取|搜索|收件箱).{0,12}(?:邮件|邮箱)|(?:send|read|search|list).{0,12}(?:mail|email)|\binbox\b/i.test(text)) {
    connectorProviders.add('mail')
  }
  for (const name of used) {
    const provider = connectorProvider(name)
    if (provider) connectorProviders.add(provider)
  }

  const artifactKinds = new Set()
  const addKind = (kind, pattern) => {
    if (pattern.test(text)) artifactKinds.add(kind)
  }
  addKind('html', /(?:网页|网站|页面)|\b(?:website|webpage|landing page|html|css|frontend|react|vue)\b/i)
  addKind('presentation', /(?:幻灯片|演示文稿)|\b(?:pptx?|powerpoint|slides?|presentation)\b/i)
  addKind('document', /(?:word\s*)?文档|\b(?:docx?|word document)\b/i)
  addKind('spreadsheet', /(?:表格|工作簿)|\b(?:xlsx?|spreadsheet|workbook)\b/i)
  addKind('pdf', /\bpdf\b/i)
  addKind('image', /(?:图片|图像|插图|封面)|\b(?:image|picture|illustration|cover art)\b/i)
  addKind('media', /(?:视频|音频)|\b(?:video|audio|media)\b/i)
  addKind('archive', /(?:压缩包|打包|解压)|\b(?:archive|zip|tar)\b/i)
  for (const name of used) {
    for (const [kind, names] of Object.entries(ARTIFACT_KIND_TOOLS)) {
      if (names.has(name)) artifactKinds.add(kind)
    }
  }

  return {
    legacyFullCatalog: false,
    localTask,
    includeWeb,
    includeBrowser,
    verifyHtml: needsHtmlVerification(text),
    includeMcp,
    explicitMcp,
    includeAllConnectors: genericRemote,
    connectorProviders,
    historicalTools: used,
    artifactKinds,
    includeGit: /(?:\bgit\b|提交|推送|版本库)/i.test(text) || [...used].some((name) => name.startsWith('git_')),
    includeDocker: /(?:\bdocker\b|\bcontainer\b|容器)/i.test(text) || used.has('docker_exec'),
    includeWait: /(?:等待|定时|到.{0,12}时间)|\b(?:wait|sleep|until)\b/i.test(text) || used.has('sleep_until'),
    includeRuntimePlugins: /(?:运行时插件|插件工具)|\b(?:runtime plugin|plugin tool)s?\b/i.test(text),
  }
}
