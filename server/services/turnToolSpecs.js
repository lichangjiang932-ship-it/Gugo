import { CONNECTOR_TOOL_NAMES } from './connectorTools.js'
import { projectToolSpecs } from '../core/hostVerificationPolicy.js'
import { listEnabledIntegrationToolNames } from './integrationsStore.js'
import {
  getBuiltinSpec,
  getDynamicToolSpecRegistrationId,
  inheritDynamicToolSpecRegistration,
  matchesDynamicToolRegistration,
} from './toolRegistry.js'
import { getUserToolPermissions } from '../db.js'
import { isToolVisibleInPermissionMode } from '../utils/approvalPolicy.js'
import { hasConfiguredLspProvider } from './lspRuntime.js'
import { isRunCodeExecutionEnabled } from './localFileAccessService.js'
import {
  CODEX_MODELS_TOOL_NAME,
} from './codexAppServerTool.js'
import { isCodexAppServerModelCatalogAvailable } from './codexAppServerRuntime.js'
import { normalizeDirectoryAuthorizationResolutions } from './turnResolutionRuntime.js'
import { discoverTurnToolResources, SKILL_RESOURCE_TOOL_NAME } from './turnToolResourceDiscovery.js'

function normalizeNames(values, limit = 256) {
  return [...new Set((Array.isArray(values) ? values : []).map(String).map((name) => name.trim()).filter(Boolean))]
    .slice(0, limit)
}

function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (!value || typeof value !== 'object') return value
  return Object.keys(value).sort().reduce((result, key) => {
    if (value[key] !== undefined) result[key] = canonicalizeJson(value[key])
    return result
  }, {})
}

function canonicalizeToolSpec(spec) {
  return inheritDynamicToolSpecRegistration(canonicalizeJson(spec), spec)
}

const LOCAL_TASK_TOOL_NAMES = new Set([
  'list_directory', 'read_file', 'read_artifact_source', 'write_file', 'edit_file', 'multi_edit', 'apply_patch', 'patch_file',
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

const ARTIFACT_KIND_TOOLS = {
  html: new Set(['create_html_app', 'generate_image', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  presentation: new Set(['create_pptx', 'generate_image', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  document: new Set(['create_docx', 'generate_image', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  spreadsheet: new Set(['create_xlsx']),
  pdf: new Set(['create_pdf', 'render_pdf_pages', 'pdf_info', 'pdf_text', 'pdf_transform', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  image: new Set(['generate_image', 'render_pdf_pages', 'image_info', 'image_transform', 'inspect_visual_artifact']),
  media: new Set(['media_probe', 'media_transform', 'image_info', 'image_transform']),
  archive: new Set(['archive_create', 'archive_list', 'archive_extract', 'batch_rename', 'file_hash_manifest']),
}

const CONNECTOR_PROVIDERS = [
  'microsoft_teams', 'google_calendar', 'google_sheets', 'google_drive', 'connected_app',
  'qq_mail', 'salesforce', 'confluence', 'dropbox', 'onedrive', 'todoist', 'zendesk',
  'hubspot', 'airtable', 'clickup', 'gitlab', 'github', 'notion', 'slack', 'discord',
  'linear', 'trello', 'asana', 'monday', 'jira', 'mail',
]

const PROVIDER_ALIASES = new Map([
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

function toolName(spec) {
  return String(spec?.function?.name || '')
}

// Local tools require workspace/path authority. Turn controls and standalone
// web research do not; their independent execution policies still apply.
const WORKSPACE_INDEPENDENT_CONTROL_TOOLS = new Set([
  'load_skill',
  'search_tools',
  'manage_todos',
  'read_artifact_source',
  'reflect',
  'request_clarification',
  'request_directory',
  'set_deliverables',
  'sleep_until',
])
const WORKSPACE_INDEPENDENT_CONNECTOR_TOOLS = new Set(CONNECTOR_TOOL_NAMES)
const WORKSPACE_INDEPENDENT_WEB_TOOLS = new Set(['web_search', 'fetch_url'])
const DIRECTORY_READ_TOOLS = new Set([
  'list_directory', 'find_files', 'grep_code', 'find_symbol', 'list_imports',
])
const FILE_READ_TOOLS = new Set([
  'read_file', 'image_info', 'media_probe', 'pdf_info', 'pdf_text',
  'archive_list', 'file_hash_manifest', 'inspect_visual_artifact',
])
const FILE_WRITE_TOOLS = new Set([
  'write_file', 'edit_file', 'multi_edit', 'apply_patch', 'patch_file',
  'file_download', 'image_transform', 'pdf_transform', 'archive_create',
  'archive_extract', 'batch_rename', 'rewind_files',
])
const SHELL_TOOLS = new Set([
  'bash_exec', 'run_command', 'run_project_check', 'run_test', 'docker_exec',
  'bash_background', 'process_list', 'process_kill', 'media_transform',
])
const CODE_EXECUTION_TOOLS = new Set(['run_code'])
const GIT_READ_TOOLS = new Set(['git_status', 'git_diff', 'git_log', 'git_blame'])
const GIT_WRITE_TOOLS = new Set(['git_commit', 'git_push', 'git_rollback', 'git_write'])

function workspaceToolCapabilities(status) {
  if (status === undefined) return null
  const value = status && typeof status === 'object' ? status : {}
  const grants = (Array.isArray(value.grants) ? value.grants : []).filter((grant) => grant?.available !== false)
  const directoryGrants = grants.filter((grant) => grant?.resourceType === 'directory')
  const writableGrants = grants.filter((grant) => grant?.accessMode === 'read_write')
  const writableDirectoryGrants = directoryGrants.filter((grant) => grant?.accessMode === 'read_write')
  const trustStates = [value.workspace?.trust, ...(Array.isArray(value.trustedWorkspaces) ? value.trustedWorkspaces : [])]
    .filter((entry) => entry && typeof entry === 'object')
  const workspaceTrusted = value.workspace?.sharedTrusted === true || value.workspace?.trust?.trusted === true
  const workspaceEffective = workspaceTrusted ? value.workspace?.trust?.effective || {} : {}
  const bypass = value.bypassEnabled === true
  const allFiles = value.allFilesEnabled === true
  const localExecution = value.runtime?.localCodeExecutionEnabled === true
  const runCodeExecution = typeof value.runtime?.runCodeExecutionEnabled === 'boolean'
    ? value.runtime.runCodeExecutionEnabled
    : localExecution || workspaceEffective.shell === true
  const globalGit = trustStates.some((entry) => entry?.global?.git === true)
  const globalGitMutation = trustStates.some((entry) => entry?.global?.gitMutation === true)
  const trustedGit = trustStates.some((entry) => entry?.trusted === true && entry?.effective?.git === true)
  const trustedGitMutation = trustStates.some((entry) => entry?.trusted === true && entry?.effective?.gitMutation === true)
  const fileRead = bypass || allFiles || grants.length > 0 || workspaceEffective.fileSystem === true
  const directoryRead = bypass || allFiles || directoryGrants.length > 0 || workspaceEffective.fileSystem === true
  const fileWrite = bypass || allFiles || writableGrants.length > 0 || workspaceEffective.fileSystemWrite === true
  const shell = localExecution && (
    bypass || writableDirectoryGrants.length > 0 || workspaceEffective.shell === true
  )
  // A file grant (for example an explicitly selected source PDF) does not
  // authorize command execution in its parent directory. It does, however,
  // make command execution requestable: the model must retain the command
  // schema so it can request the missing read-write directory and then pass
  // the normal per-call approval gate. Hiding the schema made normal mode look
  // less capable than bypass and prompted models to tell users to change modes.
  const shellRequestable = localExecution && (fileRead || directoryRead || fileWrite)
  const codeExecution = runCodeExecution
  const git = (bypass && globalGit) || trustedGit
  const gitWrite = (bypass && globalGitMutation) || trustedGitMutation
  return {
    authorized: fileRead || directoryRead || fileWrite || shell || git || gitWrite,
    fileRead,
    directoryRead,
    fileWrite,
    shell,
    shellRequestable,
    codeExecution,
    git,
    gitWrite,
  }
}

function dynamicToolSpecRegistrationState(spec, { userId = null } = {}) {
  const registrationId = getDynamicToolSpecRegistrationId(spec)
  if (!registrationId) return { bound: false, current: false }
  return {
    bound: true,
    current: matchesDynamicToolRegistration(toolName(spec), registrationId, { userId }),
  }
}

function workspaceToolVisible(spec, capabilities, {
  userId = null,
  permissionMode = 'normal',
} = {}) {
  const name = toolName(spec)
  if (name === CODEX_MODELS_TOOL_NAME) return isCodexAppServerModelCatalogAvailable()
  if (CODE_EXECUTION_TOOLS.has(name)) {
    return capabilities ? capabilities.codeExecution : isRunCodeExecutionEnabled()
  }
  if (!capabilities) return true
  // A dynamic provider that deliberately replaces a local tool inherits that
  // tool's workspace boundary. Checking the local slots first prevents a
  // plugin named read_file/bash_exec/git_status from acquiring broader
  // authority merely because it owns a current dynamic registration.
  if (DIRECTORY_READ_TOOLS.has(name)) return capabilities.directoryRead
  if (FILE_READ_TOOLS.has(name)) return capabilities.fileRead
  if (FILE_WRITE_TOOLS.has(name)) return capabilities.fileWrite
  if (SHELL_TOOLS.has(name)) return capabilities.shell || capabilities.shellRequestable
  if (GIT_READ_TOOLS.has(name)) return capabilities.git
  if (GIT_WRITE_TOOLS.has(name)) return capabilities.gitWrite
  // Standalone web research retains turn, URL and approval policies without filesystem authority.
  if (WORKSPACE_INDEPENDENT_WEB_TOOLS.has(name)) return true
  if (name === SKILL_RESOURCE_TOOL_NAME) return true
  // Non-local dynamic capability providers and connected apps own their own
  // capability and approval boundaries; workspace grants are unrelated.
  const dynamicState = dynamicToolSpecRegistrationState(spec, { userId })
  if (dynamicState.current || WORKSPACE_INDEPENDENT_CONNECTOR_TOOLS.has(name)) return true
  if (!capabilities.authorized) {
    // Plan mode without a workspace grant has exactly one useful capability:
    // ask the user to authorize a directory. Keeping any other schema visible
    // would imply access the runtime does not have.
    if (permissionMode === 'plan') return name === 'request_directory'
    return WORKSPACE_INDEPENDENT_CONTROL_TOOLS.has(name)
  }
  return true
}

function userToolOverrides(userId, provided) {
  if (provided && typeof provided === 'object' && !Array.isArray(provided)) return provided
  if (!userId) return {}
  try {
    return getUserToolPermissions(userId)
  } catch {
    return {}
  }
}

function connectorProvider(name) {
  return CONNECTOR_PROVIDERS.find((provider) => name === provider || name.startsWith(`${provider}_`)) || null
}

function historicalToolNames(messages) {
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

function emitToolDecision(onDecision, decision) {
  if (typeof onDecision !== 'function') return
  try {
    onDecision(decision)
  } catch {
    // Diagnostics are advisory and must never block tool discovery.
  }
}

function serializeToolPolicy(policy) {
  return {
    legacyFullCatalog: policy.legacyFullCatalog === true,
    localTask: policy.localTask === true,
    includeWeb: policy.includeWeb === true,
    includeBrowser: policy.includeBrowser === true,
    includeMcp: policy.includeMcp === true,
    includeAllConnectors: policy.includeAllConnectors === true,
    includeRuntimePlugins: policy.includeRuntimePlugins === true,
    connectorProviders: [...(policy.connectorProviders || [])].sort(),
    artifactKinds: [...(policy.artifactKinds || [])].sort(),
    includeGit: policy.includeGit === true,
    includeDocker: policy.includeDocker === true,
    includeWait: policy.includeWait === true,
  }
}

function intentToolVisible(name, policy, spec) {
  if (policy.legacyFullCatalog || policy.historicalTools?.has(name)) return true
  if (name.startsWith('browser_')) return policy.includeBrowser === true
  const provider = connectorProvider(name)
  if (provider) {
    return policy.includeAllConnectors === true || policy.connectorProviders?.has(provider) === true
  }
  if (name.startsWith('mcp__')) return policy.explicitMcp === true
  // Runtime-plugin schemas stay deferred unless the user explicitly requests plugin tools.
  if (getDynamicToolSpecRegistrationId(spec)) return policy.includeRuntimePlugins === true
  return true
}

export function normalizeServerToolsConfig(value) {
  const disabled = normalizeNames(value?.disabled)
  const disabledSet = new Set(disabled)
  const enabled = normalizeNames(value?.enabled).filter((name) => !disabledSet.has(name))
  return { enabled, disabled }
}

export function applyDirectoryAuthorizationToolsConfig(toolsConfig, resolution) {
  const normalized = normalizeServerToolsConfig(toolsConfig)
  const resolutions = normalizeDirectoryAuthorizationResolutions(resolution)
  const accessModes = resolutions.map((entry) => (
    String(entry.access_mode || entry.accessMode || '').trim()
  ))
  const accessMode = accessModes.includes('read_write')
    ? 'read_write'
    : accessModes.includes('read_only') ? 'read_only' : ''
  if (!accessMode) return normalized

  const required = [
    'list_directory',
    'read_file',
    ...(accessMode === 'read_write'
      ? ['write_file', 'edit_file', 'apply_patch', 'patch_file', 'bash_exec', 'run_command']
      : []),
  ]
  const enabled = new Set(normalized.enabled)
  const disabled = new Set(normalized.disabled)
  for (const name of required) {
    // Directory authorization grants a path boundary; it must not silently
    // override the independent per-tool execution switch. Keep disabled
    // tools discoverable, but let the runtime gate reject their calls.
    if (!disabled.has(name)) enabled.add(name)
  }
  return {
    enabled: [...enabled].sort(),
    disabled: [...disabled].sort(),
  }
}

export function restoreDirectoryAuthorizationToolSpecs(baseSpecs, resolution, fallbackSpecs = []) {
  const current = Array.isArray(baseSpecs) ? baseSpecs : []
  const resolutions = normalizeDirectoryAuthorizationResolutions(resolution)
  const accessModes = resolutions.map((entry) => (
    String(entry.access_mode || entry.accessMode || '').trim()
  ))
  const accessMode = accessModes.includes('read_write')
    ? 'read_write'
    : accessModes.includes('read_only') ? 'read_only' : ''
  if (!accessMode) return current

  const requiredNames = new Set([
    'list_directory',
    'read_file',
    ...(accessMode === 'read_write'
      ? ['write_file', 'edit_file', 'apply_patch', 'patch_file', 'bash_exec', 'run_command']
      : []),
  ])
  const restored = new Map()
  for (const spec of current) {
    const name = String(spec?.function?.name || '')
    if (name) restored.set(name, spec)
  }
  for (const spec of Array.isArray(fallbackSpecs) ? fallbackSpecs : []) {
    const name = String(spec?.function?.name || '')
    if (requiredNames.has(name) && !restored.has(name)) restored.set(name, spec)
  }
  return [...restored.values()]
}

export function applyServerToolsConfig(specs, toolsConfig) {
  const current = (Array.isArray(specs) ? specs : []).filter((spec) => (
    Boolean(String(spec?.function?.name || '').trim())
  ))
  const { disabled } = normalizeServerToolsConfig(toolsConfig)
  const disabledNames = new Set(disabled)
  return current.filter((spec) => !disabledNames.has(toolName(spec)))
}

export function projectToolSpecsForPermissionMode(specs, permissionMode = 'normal') {
  return (Array.isArray(specs) ? specs : []).filter((spec) => (
    !(permissionMode === 'plan' && getDynamicToolSpecRegistrationId(spec))
      && isToolVisibleInPermissionMode(toolName(spec), permissionMode)
  ))
}

export function projectToolSpecsForRuntimePolicy(specs, {
  userId = null,
  toolsConfig = null,
  permissionMode = 'normal',
  fileAccessStatus = undefined,
  userToolPermissions = undefined,
  onExcluded = null,
} = {}) {
  const disabledByTurn = new Set(normalizeServerToolsConfig(toolsConfig).disabled)
  const overrides = userToolOverrides(userId, userToolPermissions)
  const capabilities = workspaceToolCapabilities(fileAccessStatus)
  return projectToolSpecs((Array.isArray(specs) ? specs : []).filter((spec) => {
    const name = toolName(spec)
    const dynamicState = dynamicToolSpecRegistrationState(spec, { userId })
    let reason = null
    let stage = 'availability'
    if (!name) reason = 'invalid_schema'
    else if (name === 'lsp' && !hasConfiguredLspProvider()) reason = 'lsp_not_configured'
    else if (name === CODEX_MODELS_TOOL_NAME && !isCodexAppServerModelCatalogAvailable()) {
      reason = 'codex_app_server_unavailable'
    }
    else if (disabledByTurn.has(name)) reason = 'tool_disabled'
    else if (overrides[name] === false) reason = 'user_tool_disabled'
    else if (dynamicState.bound && !dynamicState.current) {
      reason = 'dynamic_tool_registration_stale'
      stage = 'permission'
    } else if (permissionMode === 'plan' && dynamicState.current) {
      reason = 'permission_mode_plan_dynamic_tool'
      stage = 'permission'
    } else if (!isToolVisibleInPermissionMode(name, permissionMode)) {
      reason = 'permission_mode_plan'
      stage = 'permission'
    } else if (!workspaceToolVisible(spec, capabilities, { userId, permissionMode })) {
      reason = CODE_EXECUTION_TOOLS.has(name)
        ? 'local_code_execution_disabled'
        : capabilities?.authorized ? 'workspace_capability_unavailable' : 'workspace_authorization_required'
      stage = 'permission'
    }
    if (!reason) return true
    if (typeof onExcluded === 'function') onExcluded({ name, reason, stage })
    return false
  }))
}

export async function resolveTurnToolSpecs({
  userId,
  baseSpecs = [],
  enabledConnectorTools,
  toolsConfig = null,
  permissionMode = 'normal',
  fileAccessStatus = undefined,
  userToolPermissions = undefined,
  prompt = '',
  messages = [],
  skillIds = [],
  onDecision = null,
  onDeferredSpecs = null,
} = {}) {
  const policy = resolveTurnToolPolicy({ prompt, messages, skillIds })
  const { mcpSpecs, browserSpecs, runtimeSpecs, skillResourceSpec, discoveryIssues } =
    await discoverTurnToolResources({ userId, skillIds })
  const merged = new Map()
  const deliveryControlSpec = getBuiltinSpec('set_deliverables')
  for (const spec of [...baseSpecs, deliveryControlSpec, skillResourceSpec, ...mcpSpecs, ...browserSpecs, ...runtimeSpecs]) {
    const name = String(spec?.function?.name || '')
    if (name === 'lsp' && !hasConfiguredLspProvider()) continue
    if (name) merged.set(name, spec)
  }
  let connectorTools = enabledConnectorTools
  if (!Array.isArray(connectorTools)) {
    try {
      connectorTools = listEnabledIntegrationToolNames({ userId })
    } catch {
      connectorTools = []
      discoveryIssues.push({ source: 'integrations', reason: 'discovery_failed' })
    }
  }
  const connectorNames = new Set(CONNECTOR_TOOL_NAMES)
  const enabledConnectorNames = new Set(connectorTools)
  const excludedByName = new Map()
  const exclude = (name, reason, stage = 'availability') => {
    if (name && !excludedByName.has(name)) excludedByName.set(name, { name, stage, reason })
    return false
  }
  const readySpecs = [...merged.values()].filter((spec) => {
    const name = toolName(spec)
    if (name === SKILL_RESOURCE_TOOL_NAME && !skillResourceSpec) {
      return exclude(name, 'skill_resource_not_selected')
    }
    if (connectorNames.has(name)) {
      if (!enabledConnectorNames.has(name)) return exclude(name, 'integration_disabled')
    }
    return true
  })
  const deferredSpecs = projectToolSpecsForRuntimePolicy(readySpecs, {
    userId,
    toolsConfig,
    permissionMode,
    fileAccessStatus,
    userToolPermissions,
    onExcluded: ({ name, reason, stage }) => exclude(name, reason, stage),
  }).map(canonicalizeToolSpec)
    .sort((left, right) => String(left?.function?.name || '').localeCompare(String(right?.function?.name || ''), 'en'))
  if (typeof onDeferredSpecs === 'function') {
    try { onDeferredSpecs(deferredSpecs) } catch { /* discovery diagnostics must not block the turn */ }
  }
  const resolvedSpecs = deferredSpecs.filter((spec) => {
    const name = toolName(spec)
    return intentToolVisible(name, policy, spec) || exclude(name, 'intent_not_selected', 'intent')
  })
  const resolvedNames = new Set(resolvedSpecs.map(toolName))
  emitToolDecision(onDecision, {
    version: 1,
    policy: serializeToolPolicy(policy),
    candidateToolNames: [...merged.keys()].sort().slice(0, 256),
    eligibleToolNames: [...resolvedNames].sort().slice(0, 256),
    excludedTools: [...excludedByName.values()]
      .sort((left, right) => left.name.localeCompare(right.name, 'en'))
      .slice(0, 256),
    discoveryIssues: discoveryIssues.slice(0, 16),
  })
  return resolvedSpecs
}
