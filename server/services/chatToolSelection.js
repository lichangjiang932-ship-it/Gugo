import { DSH_ADAPTER_INTENT, DSH_ADAPTER_TOOL_NAME } from '../utils/dshAdapterToolContract.js'
import { needsPlan } from './loop/workCycle.js'
import { withoutScopedFileProhibitions } from './loop/requestedMutationContract.js'
import { stableUniqueSpecs, toolName } from './chatToolSpecOrdering.js'
import { CONNECTOR_TOOL_NAMES } from '../utils/connectorToolSpecs.js'
import { getDynamicToolSpecRegistrationId } from '../utils/toolSchemaCatalog.js'
import { resolveTurnToolPolicy } from './turnToolPolicy.js'
import { classifySingleFileHtmlIntent, isDirectWebpageOrder, resolveArtifactDeliveryTargets } from '../../shared/artifactIntent.js'
import {
  isToolFreeResponseRequest,
  hasMutationExecutionIntent,
  isExecutionCapabilityChallenge,
  normalizeTurnIntentMode,
  shouldRequireExecution,
} from '../utils/executionIntent.js'
import {
  ANALYSIS_ONLY_REQUEST,
  CODE_EXECUTION_INTENT,
  CODE_IMMUTABILITY_CONTRACT,
  CODE_INTERFACE_PRESERVATION,
  EXECUTION_CONTINUATION,
  EXECUTION_REVISION,
  EXECUTION_REVISION_REQUIREMENT,
  EXPLICIT_READ_ONLY,
  GLOBAL_READ_ONLY,
  LOCAL_FILE_MUTATION_DIRECTIVE,
  LOCAL_FILE_TARGET_REFERENCE,
  LOCAL_LAYOUT_WRITE_BOUNDARY,
  NON_CLAIMING_REPORT_BOUNDARY,
  NO_FILE_EDITS_DIRECTIVE,
  READ_ONLY_EXPLANATION_QUESTION,
  RESPONSE_ONLY_REQUIREMENT,
  SCOPED_CONTENT_FIDELITY_BOUNDARY,
  SCOPED_CONTENT_PRESERVATION_BOUNDARY,
  SCOPED_READ_ONLY_VERIFIER,
  SCOPED_SOURCE_READ_ONLY_BOUNDARY,
  VALIDATION_ASSET_PRESERVATION,
  hasSeparateSourceImplementationOrder,
} from '../utils/chatToolSelectionPatterns.js'

const BASE_DISCOVERY_TOOL_NAMES = new Set(['load_skill', 'search_tools', 'web_search'])
const LOCAL_READ_AMBIENT_TOOL_NAMES = new Set([...BASE_DISCOVERY_TOOL_NAMES, 'read_file', 'list_directory', 'grep_code'])
const LOCAL_READ_CORE_TOOL_NAMES = new Set([...LOCAL_READ_AMBIENT_TOOL_NAMES, 'request_directory', 'git_diff', 'request_clarification'])
const LOCAL_MUTATION_REQUIRED_TOOL_NAMES = new Set([...LOCAL_READ_CORE_TOOL_NAMES, 'write_file', 'edit_file', 'apply_patch', 'bash_exec', 'run_project_check'])
const SYMBOL_LOOKUP_INTENT = /\b(?:find_symbol|callers? of|(?:trace|find|list) (?:all )?callers|who calls|call sites?|call graph|find (?:all )?references|(?:usages of|references to)|(?:function|symbol) definition)\b|调用方|调用链|调用关系|调用位置|哪里调用|哪些地方调用|符号定义|函数定义|查找引用|引用位置|哪些测试会受影响/iu
const SCRIPT_PATH = /(?<![\p{L}\p{N}_@./\\-])[\p{L}\p{N}_@./\\-]+\.[cm]?[jt]sx?\b/giu
// Stable orthogonal core toolset for frontier models in `light` loop policy mode (constant KV cache prefix).
export const STABLE_LIGHT_CORE_TOOL_NAMES = Object.freeze(new Set([
  ...LOCAL_READ_CORE_TOOL_NAMES,
  'find_files', 'write_file', 'edit_file', 'apply_patch', 'bash_exec',
  'git_status', 'lsp', 'Agent', 'manage_todos', 'fetch_url',
]))
const CONNECTOR_TOOL_NAME_SET = new Set(CONNECTOR_TOOL_NAMES)
const GENERATOR_TOOL_NAMES = new Set([
  'create_docx', 'create_html_app', 'create_pdf', 'create_pptx', 'create_xlsx',
  'generate_image', 'render_pdf_pages',
])
const LOCAL_CONTEXT_REFERENCE = /(?:网页|网站|页面|幻灯片|演示文稿|文档|表格|工作簿|图片|图像|视频|音频|压缩包|文件|目录|文件夹|项目|代码|源码)|\b(?:website|webpage|html|css|javascript|typescript|react|vue|frontend|pptx?|powerpoint|slides?|docx?|xlsx?|spreadsheet|pdf|image|video|audio|archive|zip|file|folder|directory|project|repository|repo|workspace|codebase|source code|readme|changelog|license|contributing|makefile|dockerfile)\b/i
const SKILL_RESOURCE_INTENT = /\b(?:skill|template|preset|asset)s?\b|技能|模板|素材/i
// Scripts the intent vocabulary does not read: kana, Hangul, Cyrillic, Greek,
// Arabic, Hebrew, Thai, Devanagari, and Latin with diacritics (es/fr/de/pt…).
// Escaped ranges: a literal Thai or Devanagari mark in a class reads as a
// combining character to the linter (and to some editors).
const UNCOVERED_LANGUAGE_SCRIPT = /[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0370-\u03ff\u0620-\u06ff\u05d0-\u05ea\u0e01-\u0e5b\u0904-\u097f\u00c0-\u024f]/u
// Romance-language imperatives often carry no diacritic ("Arregla el error en
// app.js"); these common work verbs cover that case without an English clash.
const ROMANCE_WORK_VERB = /\b(?:arregla|corrige|corrija|repara|ejecuta|crea|cree|escribe|modifica|actualiza|elimina|borra|corrigez|r[ée]pare|ex[ée]cute|cr[ée]e|[ée]cris|modifie|supprime|correggi|esegui|scrivi|aggiorna|conserta|crie|escreva|atualize|remova)\b/iu
const UNCOVERED_LANGUAGE_NO_CHANGE = /(?:変更|編集|修正|書き換え)(?:は)?しない|(?:変更|編集)しないで|読むだけ|수정하지\s*마|변경하지\s*마|읽기만|не\s+(?:изменяй|меняй|редактируй)|только\s+чита|nicht\s+(?:ändern|bearbeiten|verändern)|\bno\s+(?:modifiques|cambies|edites)\b|\bne\s+(?:modifie|change)\s+pas\b|\bnon\s+modificare\b|\bnão\s+(?:modifique|altere)\b|\bsolo\s+(?:lee|lectura)\b|\blecture\s+seule\b/iu
const ANY_FILE_TARGET = /(?:^|[\s"'`(])(?:[a-z]:[\\/]|\.\.?[\\/]|\/)?(?:[\p{L}\p{N}_@%+.,()[\]{} -]+[\\/])*[\p{L}\p{N}_@%+-]+\.[a-z0-9]{1,12}(?=$|[\s"'`),.;:!?，。；：！？぀-ヿ가-힯])/iu

/**
 * A request in a language the intent vocabulary cannot read, naming a concrete
 * file. Its verbs are unknown, so whether it is a work order cannot be told from
 * words — but naming a file is strong evidence of one. The edit tools are then
 * offered, as Claude Code always offers them; only the offer changes. Execution
 * still goes through the read-only, directory and approval gates, and the
 * turn's completion policy is not touched.
 */
function uncoveredLanguageFileRequest(text) {
  const prompt = String(text || '')
  if (!ANY_FILE_TARGET.test(prompt)) return false
  // "Read it, don't change it" in those languages keeps the read tier: the
  // offer follows the reader's own boundary even where the vocabulary is thin.
  if (UNCOVERED_LANGUAGE_NO_CHANGE.test(prompt)) return false
  return UNCOVERED_LANGUAGE_SCRIPT.test(prompt) || ROMANCE_WORK_VERB.test(prompt)
}
const ARTIFACT_SOURCE_REFERENCE = /(?:当前|已有|先前|之前).{0,24}(?:产物|文档|文件)|\b(?:current|existing|previous|prior|generated)\b.{0,24}\b(?:artifact|document|file|output)\b/i
const IMAGE_TOOL_INTENT = /(?:图片|图像|照片|插图|配图|背景图|抠图|裁剪|缩放|旋转|水印)|\b(?:image|photo|picture|illustration|background|crop|resize|rotate|png|jpe?g|webp|svg)\b/i
const ARTIFACT_KIND_PRIMARY_GENERATORS = {
  presentation: 'create_pptx',
  document: 'create_docx',
  spreadsheet: 'create_xlsx',
  pdf: 'create_pdf',
  html: 'create_html_app',
  image: 'generate_image',
}
const MCP_INTENT = /(?:模型上下文协议)|\bmcp\b/i
const RUNTIME_PLUGIN_INTENT = /(?:运行时插件|插件工具)|\b(?:runtime plugin|plugin tool)s?\b/i
const CONNECTOR_PROVIDERS = [
  'microsoft_teams', 'google_calendar', 'google_sheets', 'google_drive', 'connected_app',
  'qq_mail', 'salesforce', 'confluence', 'dropbox', 'onedrive', 'todoist', 'zendesk',
  'hubspot', 'airtable', 'clickup', 'gitlab', 'github', 'notion', 'slack', 'discord',
  'linear', 'trello', 'asana', 'monday', 'jira', 'mail',
]
const CONNECTOR_PROVIDER_ALIASES = new Map([
  ['microsoft_teams', ['microsoft teams', 'ms teams', '微软 teams']],
  ['google_calendar', ['google calendar', '谷歌日历']],
  ['google_sheets', ['google sheets', '谷歌表格']],
  ['google_drive', ['google drive', '谷歌云端硬盘', '谷歌云盘']],
  ['connected_app', ['connected app', 'connected apps', '已连接应用', '连接的应用']],
  ['qq_mail', ['qq mail', 'qq email', 'qq 邮箱', 'qq邮箱']],
  ['mail', ['mail', 'email', '邮箱', '邮件']],
])
const REMOTE_MUTATION_INTENT = /(?:^|[\s,\uff0c\u3002\uff1b;!\uff01])(?:(?:please|directly|now|help\s+(?:me\s+)?|\u8bf7|\u76f4\u63a5|\u73b0\u5728|\u7acb\u5373|\u5e2e\u6211|\u7ed9\u6211)\s*){0,3}(?:send|notify|post|publish|email)\b|(?:^|[\s,\uff0c\u3002\uff1b;!\uff01])(?:(?:\u8bf7|\u76f4\u63a5|\u73b0\u5728|\u7acb\u5373|\u5e2e\u6211|\u7ed9\u6211)\s*){0,3}(?:\u53d1\u9001|\u901a\u77e5(?!\s*(?:\u9875\u9762|\u8bbe\u7f6e|\u914d\u7f6e|\u9762\u677f|\u6837\u5f0f|\u7ec4\u4ef6))|\u53d1\u5e03(?=[^\uff0c\u3002\uff1b\r\n]{0,20}(?:\u901a\u77e5|\u6d88\u606f|\u516c\u544a|\u5e16\u5b50|\u5230|\u81f3)))|\b(?:create|update|delete|add)\b[^.!?\r\n]{0,48}\b(?:slack|notion|airtable|jira|salesforce|asana|trello|discord|calendar)\b|(?:slack|notion|airtable|jira|salesforce|asana|trello|discord|\u90ae\u7bb1|\u65e5\u5386)[^\uff0c\u3002\uff1b\r\n]{0,32}(?:\u53d1\u9001|\u53d1\u5e03|\u521b\u5efa|\u65b0\u5efa|\u66f4\u65b0|\u5220\u9664|\u6dfb\u52a0)/i
const GIT_MUTATION_INTENT = /\bgit\s+(?:branch|checkout|switch|commit|push|revert|rollback)\b|\b(?:commit|push)\b|(?:\u63d0\u4ea4|\u63a8\u9001|\u56de\u6eda).{0,12}(?:\u4ee3\u7801|\u4ed3\u5e93|\u5206\u652f|git)|(?:\u5efa\u7acb|\u521b\u5efa|\u65b0\u5efa|\u5207\u6362|\u5207\u5230).{0,8}\u5206\u652f/i
const FILE_REWIND_INTENT = /\b(?:revert|undo|rollback)\b|\brestore\b[^.!?\r\n]{0,40}\b(?:file|change|edit|original|previous|state)\b|(?:\u56de\u6eda|\u64a4\u9500|\u6062\u590d\u539f\u72b6|\u8fd8\u539f(?:\u6587\u4ef6|\u6539\u52a8|\u4fee\u6539|\u66f4\u6539|\u539f\u72b6)?)/i
const BROWSER_EXECUTION_INTENT = /\b(?:use|open|launch)\s+(?:the\s+)?browser\b|\b(?:navigate|visit)\s+(?:to\s+)?(?:https?:\/\/|(?:the\s+)?(?:page|site|website)\b)|\b(?:click|press|select)\s+(?:on\s+)?(?:the\s+)?(?:button|link|tab|menu|element)\b|\b(?:take|capture)\s+(?:a\s+)?screenshot\b|\bbrowser\s+automation\b|(?:\u4f7f\u7528|\u7528|\u6253\u5f00|\u542f\u52a8)\s*\u6d4f\u89c8\u5668|(?:\u8bbf\u95ee|\u8fdb\u5165)(?:\u7f51\u9875|\u7f51\u7ad9|\u7f51\u5740|\u9875\u9762)|(?:\u70b9\u51fb|\u6309\u4e0b|\u9009\u62e9)(?:\u6309\u94ae|\u94fe\u63a5|\u6807\u7b7e|\u83dc\u5355|\u5143\u7d20)|(?:\u7f51\u9875|\u9875\u9762)\u622a\u56fe|\u622a\u56fe(?:\u7f51\u9875|\u9875\u9762)/i
const WEB_LOOKUP_INTENT = /\b(?:search|research)\s+(?:the\s+)?(?:web|internet|online)\b|\blook\s+up\b[^.!?\r\n]{0,48}\bonline\b|\b(?:use|run|do)\s+(?:a\s+)?web\s+search\b|\bweb\s+search\b(?![^.!?\r\n]{0,32}\b(?:page|panel|settings?|configuration|option|feature|button|ui|style)\b)|\b(?:fetch|open|read|inspect|visit)\s+https?:\/\/|(?:\u8054\u7f51\u641c\u7d22|\u7f51\u7edc\u641c\u7d22)(?![^\uff0c\u3002\uff1b\r\n]{0,24}(?:\u9875\u9762|\u9762\u677f|\u8bbe\u7f6e|\u914d\u7f6e|\u9009\u9879|\u529f\u80fd|\u6309\u94ae|\u754c\u9762|\u6837\u5f0f))|(?:\u5728\u7f51\u4e0a|\u5230\u7f51\u4e0a|\u4ece\u7f51\u4e0a|\u5728\u7ebf)(?:\u641c\u7d22|\u67e5\u627e|\u67e5\u8be2|\u68c0\u7d22|\u8c03\u7814)|(?:\u641c\u7d22|\u67e5\u627e|\u67e5\u8be2|\u68c0\u7d22|\u8c03\u7814)(?:\u4e00\u4e0b|\u4e0b)?(?:\u4e92\u8054\u7f51|\u7f51\u7edc|\u7f51\u9875|\u7f51\u4e0a|\u5728\u7ebf)/i

export function isWebLookupRequest(text) {
  return WEB_LOOKUP_INTENT.test(text)
}

function emitSelectionDecision(onDecision, decision) {
  if (typeof onDecision !== 'function') return
  try {
    onDecision(decision)
  } catch {
    // Selection diagnostics are advisory and must never block a chat turn.
  }
}

function readOnlyBoundaryText(userPrompt) {
  // Printed forms commonly contain local layout instructions such as
  // "Do not write below this line". They constrain where generated content
  // may be placed; they are not a request to keep the entire file read-only.
  // Likewise, a "read-only verifier" describes one validation component in
  // an otherwise mutating workflow. It must not downgrade the whole turn.
  // A separate whole-request boundary such as "do not modify the file" is
  // intentionally left intact and still wins below.
  const text = String(userPrompt || '')
    .replace(LOCAL_LAYOUT_WRITE_BOUNDARY, ' ')
    .replace(SCOPED_READ_ONLY_VERIFIER, ' ')
    .replace(CODE_IMMUTABILITY_CONTRACT, '$1 ')
    .replace(NON_CLAIMING_REPORT_BOUNDARY, ' ')
  // Only remove a complete, narrowly scoped code-contract clause from the
  // routing view, and only alongside an independent implementation order.
  // The original prompt still reaches the model; other prohibitions stay.
  const withoutCodeContracts = text.replace(CODE_INTERFACE_PRESERVATION, '$1 ')
  const withoutValidationContracts = hasSeparateSourceImplementationOrder(withoutCodeContracts)
    ? withoutCodeContracts.replace(VALIDATION_ASSET_PRESERVATION, '$1 ') : withoutCodeContracts
  return hasMutationExecutionIntent(withoutValidationContracts) ? withoutValidationContracts : text
}

export function isExplicitReadOnlyRequest(userPrompt) {
  const promptWithoutLayoutBoundaries = readOnlyBoundaryText(userPrompt)
  if (READ_ONLY_EXPLANATION_QUESTION.test(promptWithoutLayoutBoundaries.trim())) return false
  if (NO_FILE_EDITS_DIRECTIVE.test(promptWithoutLayoutBoundaries)) return true
  if (!EXPLICIT_READ_ONLY.test(promptWithoutLayoutBoundaries)) return false
  if (GLOBAL_READ_ONLY.test(promptWithoutLayoutBoundaries)) return true
  // A validation restriction left in place above means the edit order was
  // ambiguous or also named the protected test/configuration asset.
  if (promptWithoutLayoutBoundaries.replace(VALIDATION_ASSET_PRESERVATION, '$1 ') !== promptWithoutLayoutBoundaries
    && !hasSeparateSourceImplementationOrder(promptWithoutLayoutBoundaries)) return true
  if (!EXPLICIT_READ_ONLY.test(withoutScopedFileProhibitions(promptWithoutLayoutBoundaries))) return false

  // Only a boundary explicitly scoped to a single source/input/original may
  // coexist with a separate output mutation. Other explicit read-only wording
  // remains a whole-request boundary, even when a proposed fix is discussed.
  if (SCOPED_SOURCE_READ_ONLY_BOUNDARY.test(promptWithoutLayoutBoundaries)
    || SCOPED_CONTENT_PRESERVATION_BOUNDARY.test(promptWithoutLayoutBoundaries)
    || SCOPED_CONTENT_FIDELITY_BOUNDARY.test(promptWithoutLayoutBoundaries)) {
    return !hasMutationExecutionIntent(promptWithoutLayoutBoundaries)
  }
  return true
}

function isReadOnlyRequest(userPrompt) {
  const promptWithoutLayoutBoundaries = readOnlyBoundaryText(userPrompt)
  if (ANALYSIS_ONLY_REQUEST.test(promptWithoutLayoutBoundaries)
    && !hasMutationExecutionIntent(promptWithoutLayoutBoundaries)) return true
  return isExplicitReadOnlyRequest(promptWithoutLayoutBoundaries)
}

export function hasEffectiveReadOnlyBoundary(userPrompt, previousUserPrompt) {
  if (isExplicitReadOnlyRequest(userPrompt)) return true
  // A question about why execution was unavailable is not itself permission to
  // discard the immediately preceding read-only instruction. A later concrete
  // mutation request is evaluated normally and can start a new execution turn.
  return isExecutionCapabilityChallenge(String(userPrompt || '').trim())
    && isExplicitReadOnlyRequest(previousUserPrompt)
}

export function shouldInheritExecutionIntent(userPrompt, previousUserPrompt, { intentMode = 'auto' } = {}) {
  const current = String(userPrompt || '').trim()
  const previous = String(previousUserPrompt || '').trim()
  const revisionRequirement = EXECUTION_REVISION_REQUIREMENT.test(current)
  if (isToolFreeResponseRequest(current) || isToolFreeResponseRequest(previous)) return false
  if (normalizeTurnIntentMode(intentMode) === 'answer') return false
  if (!current || !previous || current.length > 160
    || (!EXECUTION_CONTINUATION.test(current)
      && !EXECUTION_REVISION.test(current)
      && !revisionRequirement
      && !isExecutionCapabilityChallenge(current))) return false
  if (revisionRequirement
    && RESPONSE_ONLY_REQUIREMENT.test(current)
    && !hasMutationExecutionIntent(current)) return false
  // A prior global/read-only instruction remains authoritative. A short reply
  // can confirm an existing user-authored work order, but cannot create one.
  if (isReadOnlyRequest(current) || isReadOnlyRequest(previous)) return false
  return shouldRequireExecution({ intentMode: 'auto', text: previous })
}

function localMutationIntentSource({ userPrompt, previousUserPrompt, intentMode }) {
  const current = String(userPrompt || '').trim()
  const previous = String(previousUserPrompt || '').trim()
  const hasDirectFileMutation = (value) => (
    LOCAL_FILE_TARGET_REFERENCE.test(value) && LOCAL_FILE_MUTATION_DIRECTIVE.test(value)
  )
  if (current && !isExecutionCapabilityChallenge(current)
    && (hasMutationExecutionIntent(current) || hasDirectFileMutation(current))) return current
  if (shouldInheritExecutionIntent(current, previous, { intentMode })
    && (hasMutationExecutionIntent(previous) || hasDirectFileMutation(previous))) return previous
  return ''
}

/**
 * Resolve the deterministic model-visible group for a concrete local change.
 * A null result means the request is either answer-only, an artifact contract,
 * an external mutation, or too ambiguous to narrow safely; callers then keep
 * the already-authorized catalog selected by the upstream context policy.
 */
export function resolveRequiredChatToolNames({
  userPrompt = '',
  previousUserPrompt = '',
  intentMode = 'auto',
  specs = [],
} = {}) {
  if (isToolFreeResponseRequest(userPrompt)) return null
  const source = localMutationIntentSource({ userPrompt, previousUserPrompt, intentMode })
  if (!source || REMOTE_MUTATION_INTENT.test(source)) return null
  if (WEB_LOOKUP_INTENT.test(source)
    && !LOCAL_CONTEXT_REFERENCE.test(source)
    && !LOCAL_FILE_TARGET_REFERENCE.test(source)) return null

  // An artifact-only request needs inspection and the generator, never the writer/shell.
  const artifactOnly = isArtifactOnlyRequest(userPrompt)
  const required = new Set(
    artifactOnly
      ? [...BASE_DISCOVERY_TOOL_NAMES, 'read_file', 'set_deliverables']
      : LOCAL_MUTATION_REQUIRED_TOOL_NAMES,
  )
  if (artifactOnly || /\.(?:pptx?|docx?|pdf|html?)\b/i.test(source)) {
    required.add('inspect_visual_artifact')
  }
  if (GIT_MUTATION_INTENT.test(source)) {
    for (const name of ['git_status', 'git_log', 'git_write', 'git_commit', 'git_push', 'git_rollback']) required.add(name)
  }
  if (FILE_REWIND_INTENT.test(source)) required.add('rewind_files')
  if (BROWSER_EXECUTION_INTENT.test(source)) {
    for (const spec of Array.isArray(specs) ? specs : []) {
      const name = toolName(spec)
      if (name.startsWith('browser_')) required.add(name)
    }
  }
  if (WEB_LOOKUP_INTENT.test(source)) {
    required.add('web_search')
    required.add('fetch_url')
  }
  return required
}

function connectorProviderForTool(name) {
  return CONNECTOR_PROVIDERS.find((provider) => (
    name === provider || name.startsWith(`${provider}_`)
  )) || ''
}

function explicitConnectorProviders(text) {
  const normalized = String(text || '').toLowerCase()
  const providers = new Set()
  for (const provider of CONNECTOR_PROVIDERS) {
    const aliases = CONNECTOR_PROVIDER_ALIASES.get(provider)
      || [provider, provider.replaceAll('_', ' ')]
    if (aliases.some((alias) => normalized.includes(alias))) providers.add(provider)
  }
  return providers
}

function addMatchingNames(target, specs, predicate) {
  for (const spec of specs) {
    const name = toolName(spec)
    if (name && predicate(name, spec)) target.add(name)
  }
}

function addExtensionIntentNames(selected, stableSpecs, sourceText) {
  if (RUNTIME_PLUGIN_INTENT.test(sourceText)) {
    addMatchingNames(selected, stableSpecs, (name, spec) => name !== DSH_ADAPTER_TOOL_NAME && Boolean(
      getDynamicToolSpecRegistrationId(spec),
    ))
  }
  if (DSH_ADAPTER_INTENT.test(sourceText)) {
    addMatchingNames(selected, stableSpecs, (name, spec) => name === DSH_ADAPTER_TOOL_NAME && Boolean(getDynamicToolSpecRegistrationId(spec)))
  }
}

function specializedControlNames(text) {
  const names = new Set()
  if (/\b(?:agent|subagent|delegate)\b|(?:子代理|委派)/i.test(text)) names.add('Agent')
  if (/\b(?:remember|memory)\b|(?:记住|记忆)/i.test(text)) names.add('remember')
  if (/\b(?:todo|task list|checklist)\b|(?:待办|任务清单)/i.test(text)) names.add('manage_todos')
  if (/\b(?:propose|draft|create|make)\s+(?:a\s+)?(?:plan|roadmap)\b|(?:制定|起草|提出|拟定|做一个)(?:一份|一个)?(?:计划|方案|规划)/i.test(text)) {
    names.add('goal_plan_propose')
  }
  if (/\b(?:wait|sleep until|schedule)\b|(?:等待|定时)/i.test(text)) names.add('sleep_until')
  return names
}

// A material library can be the subject of a new site. Keep references to
// supplied materials and workspace files on the local tool path.
function needsWebpageInputs(prompt) {
  if (ANY_FILE_TARGET.test(prompt) || /\.[a-z0-9]{1,12}(?=\p{Script=Han})/iu.test(prompt)
    || /(?:现有|已有|本地|目录|文件夹|项目|仓库|附件|上传的|提供的|读取|参考|复用|[a-z]:[\\/])|\b(?:existing|local|project|repo|repository|workspace|folder|directory|assets?|attachments?|uploaded|provided)\b/iu.test(prompt)) return true
  return /(?:这些|那些|这张|这组|这批)[^，,。！？!?；;\r\n]{0,12}(?:素材|图片|照片|文件)/u.test(prompt)
    || /(?:我的|使用|选用|导入|根据)[^，,。！？!?；;\r\n]{0,16}素材/u.test(prompt)
    || /素材(?!下载|展示|分享|交易|搜索|库?(?:网站|网页)|库$)/u.test(prompt)
}

export function isStandaloneWebpageRequest(prompt) {
  return classifySingleFileHtmlIntent(prompt) === 'create'
    && isArtifactOnlyRequest(prompt)
}

function compactSelectedToolNames({
  stableSpecs,
  userPrompt,
  previousUserPrompt,
  intentMode,
  executionRequired,
  capabilityMode,
  explicitReadOnly,
  requiredNames,
  loopPolicyMode = 'guided',
  historicalToolNames = [],
}) {
  const current = String(userPrompt || '')
  const inherited = shouldInheritExecutionIntent(current, previousUserPrompt, { intentMode })
  const sourceText = `${current}\n${inherited ? previousUserPrompt : ''}`
  // A catalog without search_tools has no safe recovery path for a deferred
  // capability. Preserve that legacy/custom catalog in full rather than
  // stranding the model with tools it cannot discover.
  if (!stableSpecs.some((spec) => toolName(spec) === 'search_tools')) {
    return new Set(stableSpecs.map(toolName))
  }
  const selected = new Set(BASE_DISCOVERY_TOOL_NAMES)
  const connectorProviders = explicitConnectorProviders(sourceText)
  const browserIntent = BROWSER_EXECUTION_INTENT.test(sourceText)
  const webIntent = isWebLookupRequest(sourceText)
  const remoteIntent = REMOTE_MUTATION_INTENT.test(sourceText) || connectorProviders.size > 0
  const localContext = LOCAL_CONTEXT_REFERENCE.test(sourceText)
    || (!webIntent && ANY_FILE_TARGET.test(sourceText))
    || LOCAL_FILE_TARGET_REFERENCE.test(sourceText)
  const priorNonGeneratorTools = [...new Set(
    (Array.isArray(historicalToolNames) ? historicalToolNames : [...(historicalToolNames || [])])
      .map((name) => String(name || '').trim())
      .filter((name) => name && !GENERATOR_TOOL_NAMES.has(name)),
  )]
  const hasPriorSessionTools = priorNonGeneratorTools.length > 0
  const artifactOnlyTurn = isArtifactOnlyRequest(current)
  const standalonePage = !explicitReadOnly
    && stableSpecs.some(spec => toolName(spec) === 'create_html_app')
    && isStandaloneWebpageRequest(current)
  const lightStableCore = loopPolicyMode === 'light'
    && !explicitReadOnly
    && (!artifactOnlyTurn || hasPriorSessionTools)
  const localExecution = !explicitReadOnly && (
    requiredNames !== null
    || (capabilityMode === 'execute' && !remoteIntent && !browserIntent && !webIntent)
    || (executionRequired && !remoteIntent)
    || (!remoteIntent && uncoveredLanguageFileRequest(current))
  )

  if (standalonePage) {
    // A fresh webpage needs the generator and visual inspection. Keep local
    // tools discoverable without carrying a prior task's file search forward.
    selected.add('inspect_visual_artifact')
  } else if (lightStableCore) {
    for (const name of STABLE_LIGHT_CORE_TOOL_NAMES) selected.add(name)
  } else if (loopPolicyMode === 'light' && explicitReadOnly) {
    for (const name of LOCAL_READ_CORE_TOOL_NAMES) selected.add(name)
    for (const name of ['find_files', 'git_status', 'lsp', 'inspect_visual_artifact', 'fetch_url', 'Agent']) {
      selected.add(name)
    }
  } else if (localExecution) {
    for (const name of requiredNames || LOCAL_MUTATION_REQUIRED_TOOL_NAMES) selected.add(name)
    if (!stableSpecs.some((spec) => toolName(spec) === 'bash_exec')) {
      selected.add('run_command')
    }
  } else if (explicitReadOnly || browserIntent) {
    for (const name of LOCAL_READ_CORE_TOOL_NAMES) selected.add(name)
  } else if (localContext) {
    for (const name of LOCAL_READ_AMBIENT_TOOL_NAMES) selected.add(name)
  }
  if (LOCAL_FILE_TARGET_REFERENCE.test(sourceText)
    || /\.(?:pptx?|docx?|xlsx?|pdf|html?)\b/i.test(sourceText)
    || (localExecution && /\.(?:txt|csv|md|json|xml)\b/i.test(sourceText))
    || IMAGE_TOOL_INTENT.test(sourceText)
    || /(?:网页|网站|页面|幻灯片|演示文稿|文档|表格|工作簿)/i.test(sourceText)) {
    selected.add('set_deliverables')
  }
  if (loopPolicyMode === 'light' && !explicitReadOnly && !standalonePage && hasPriorSessionTools) {
    const eligibleSet = new Set(stableSpecs.map(toolName))
    for (const name of priorNonGeneratorTools) {
      if (eligibleSet.has(name)) selected.add(name)
    }
  }
  if (ARTIFACT_SOURCE_REFERENCE.test(sourceText)) selected.add('read_artifact_source')
  const visualArtifactRequested = stableSpecs.some((spec) => ['create_html_app', 'create_pptx', 'create_docx', 'create_pdf'].includes(toolName(spec)))
  if (/\.(?:pptx?|docx?|pdf|html?)\b/i.test(sourceText) || visualArtifactRequested
    || (!explicitReadOnly && localExecution && /\b(?:html|webpage|landing\s*page|svg)\b|(?:网页|单文件\s*html)/iu.test(sourceText))) {
    selected.add('inspect_visual_artifact')
  }
  if (WEB_LOOKUP_INTENT.test(sourceText)) {
    selected.add('web_search')
    selected.add('fetch_url')
  }
  if (browserIntent) {
    addMatchingNames(selected, stableSpecs, (name) => name.startsWith('browser_'))
  }
  if (MCP_INTENT.test(sourceText)) {
    addMatchingNames(selected, stableSpecs, (name) => name.startsWith('mcp__'))
  }
  addExtensionIntentNames(selected, stableSpecs, sourceText)
  addMatchingNames(selected, stableSpecs, (name) => (
    CONNECTOR_TOOL_NAME_SET.has(name)
      && connectorProviders.has(connectorProviderForTool(name))
  ))
  const scriptCount = localExecution && !artifactOnlyTurn ? new Set(sourceText.match(SCRIPT_PATH)).size : 0
  const multiFileEdit = scriptCount > 1
  if (multiFileEdit || SYMBOL_LOOKUP_INTENT.test(sourceText)) selected.add('find_symbol')
  if (multiFileEdit) selected.add('manage_todos')
  const planningRequested = needsPlan(current, { standalonePage }) || (inherited && needsPlan(previousUserPrompt))
  // Keep the full planning schema discoverable for a simple single-file edit.
  // Explicit checklist requests below and previously mounted tools take priority.
  if (lightStableCore && scriptCount === 1 && !planningRequested && !hasPriorSessionTools
    && stableSpecs.some(spec => toolName(spec) === 'search_tools')) selected.delete('manage_todos')
  if (!explicitReadOnly && planningRequested && (localExecution || capabilityMode === 'execute' || visualArtifactRequested
    || stableSpecs.some(spec => toolName(spec) === 'create_xlsx'))) {
    selected.add('manage_todos')
    if (stableSpecs.some(spec => ['create_html_app', 'create_pdf'].includes(toolName(spec)))
      || selected.has('write_file') || selected.has('edit_file')) selected.add('draft_text')
  }
  const artifactRequested = stableSpecs.some((spec) => GENERATOR_TOOL_NAMES.has(toolName(spec)))
  const imageToolIntent = IMAGE_TOOL_INTENT.test(sourceText)
  const requestedKinds = artifactOnlyTurn ? resolveTurnToolPolicy({ prompt: sourceText }).artifactKinds : null
  const primaryArtifactGenerators = requestedKinds?.size
    ? new Set([...requestedKinds].map((kind) => ARTIFACT_KIND_PRIMARY_GENERATORS[kind]).filter(Boolean))
    : null
  const skillResourceNeeded = priorNonGeneratorTools.includes('load_skill')
    || SKILL_RESOURCE_INTENT.test(sourceText)
    || (artifactRequested && !artifactOnlyTurn)
  if (artifactRequested) {
    selected.add('set_deliverables')
    if (!artifactOnlyTurn) selected.add('request_clarification')
  }
  addMatchingNames(selected, stableSpecs, (name) => {
    if (GENERATOR_TOOL_NAMES.has(name)) {
      if (!artifactOnlyTurn || !primaryArtifactGenerators?.size) return true
      return name === 'generate_image'
        ? (imageToolIntent || primaryArtifactGenerators.has('generate_image'))
        : primaryArtifactGenerators.has(name)
    }
    return (skillResourceNeeded && name === 'read_skill_resource')
      || (artifactRequested && (!artifactOnlyTurn || imageToolIntent) && (name === 'image_info' || name === 'image_transform'))
      || (artifactRequested && (!artifactOnlyTurn || ARTIFACT_SOURCE_REFERENCE.test(sourceText)) && name === 'read_artifact_source')
  })
  for (const name of specializedControlNames(sourceText)) selected.add(name)
  return selected
}

/**
 * Whether this request only asks for a generated artifact.
 *
 * `resolveTurnToolPolicy().artifactKinds` is the prompt-level artifact intent
 * table (presentation/document/spreadsheet/pdf/html/image/media/archive), so this
 * reads the same table the rest of the runtime uses instead of carrying a second
 * copy of the vocabulary. It is a Set, so `size` is the test.
 */
// Keep ordinary webpage edits on the filesystem tier. Only an explicit,
// standalone single-file HTML creation order may join the office generators
// on the artifact-only tier.
const SELF_WRITING_ARTIFACT_KINDS = new Set(['presentation', 'document', 'spreadsheet', 'pdf'])
const ARTIFACT_ONLY_CODE_EXCLUSION = /(?:修复|重构|调试|排查|实现|开发|搭建|迁移|升级|补充完善|完善|优化)[^\r\n。！？!?；;]{0,14}(?:代码|组件|接口|函数|模块|项目|工程|仓库|前端|后端|页面|路由|逻辑|算法|bug)|(?:项目|开发|接口|架构|技术|设计|api)\s*文档|(?:表格|数据表格|列表)\s*(?:组件|页面|交互|排序|筛选|分页)|\b(?:refactor|debug|component|bugfix|fix\s+(?:the\s+)?(?:bug|issue|error|code|table|doc)|readme|markdown|docs?\s+in\s+repo)\b/iu

export function isArtifactOnlyRequest(text) {
  if (!text) return false
  // The turn policy recognizes "webpage" as one word.
  const kinds = resolveTurnToolPolicy({ prompt: text.replace(/\bweb\s+page\b/giu, 'webpage') }).artifactKinds
  if (!(kinds?.size > 0)) return false
  if ([...kinds].some((kind) => !SELF_WRITING_ARTIFACT_KINDS.has(kind))) {
    if (!kinds.has('html') || classifySingleFileHtmlIntent(text) !== 'create' || needsWebpageInputs(text)
      || (!isDirectWebpageOrder(text) && shouldRequireExecution({ text }))) return false
    const delivery = resolveArtifactDeliveryTargets(text)
    if (delivery.localFileTargets.length || delivery.managedArtifactTypes.length !== 1
      || delivery.managedArtifactTypes[0] !== 'html') return false
  }
  // `hasMutationExecutionIntent` is deliberately not used here: it answers "does
  // this request want the agent to do work", which is true for every artifact
  // request. The mixed signal has to be narrower.
  if (CODE_EXECUTION_INTENT.test(text) || ARTIFACT_ONLY_CODE_EXCLUSION.test(text)) return false
  // Naming a concrete file means the request points at something that already
  // exists — "E:\x\gallery.html … 现在还有几个需求" is a change order even when it
  // never says 修改. Editing that file needs the writer, so the tier stays.
  if (LOCAL_FILE_TARGET_REFERENCE.test(text)) return false
  return true
}

/** Classify disclosure and diagnostics; execution permission remains independently gated. */
export function resolveChatCapabilityMode({
  prompt = '',
  userPrompt = prompt,
  previousUserPrompt = '',
  intentMode = 'auto',
  executionRequired = false,
  loopPolicyMode = 'guided',
} = {}) {
  if (isToolFreeResponseRequest(userPrompt)) return 'answer'
  if (isReadOnlyRequest(userPrompt)) return 'answer'
  // Generating an artifact is a creative request, not a request for the shell or
  // the file writers: `create_pptx` writes the deck itself. Without this the
  // intent classifier reads "Create a PowerPoint…" as execute and mounts the
  // whole writer/shell tier — measured 41,163 B of schema (~10.3k tokens) on a
  // turn that uses 24,174 of it. The tier is kept whenever the request also asks
  // for real work ("…then patch README.md", "…with a python script").
  if (isArtifactOnlyRequest(userPrompt)) return 'answer'
  const normalized = normalizeTurnIntentMode(intentMode)
  if (normalized === 'answer') return 'answer'
  if (normalized === 'execute') return 'execute'
  if (executionRequired) return 'execute'
  if (shouldInheritExecutionIntent(userPrompt, previousUserPrompt, { intentMode: normalized })) return 'execute'
  // "Why is there no write tool?" contains the lexical sequence "write ...
  // tool", but it is a capability challenge rather than a fresh code-writing
  // order. It inherits execution only from a real preceding work request via
  // shouldInheritExecutionIntent above.
  if (CODE_EXECUTION_INTENT.test(String(userPrompt || ''))
    && !isExecutionCapabilityChallenge(userPrompt)) return 'execute'
  return shouldRequireExecution({ intentMode: normalized, text: userPrompt, loopPolicyMode }) ? 'execute' : 'answer'
}

/**
 * Return a deterministic, task-focused initial catalog. The complete
 * host-authorized catalog remains available to search_tools as deferred specs;
 * reducing initial schemas never grants execution authority or bypasses
 * approval, workspace, integration, or artifact gates.
 */
export function selectChatToolSpecs({
  prompt = '',
  userPrompt = prompt,
  previousUserPrompt = '',
  specs = [],
  intentMode = 'auto',
  executionRequired = false,
  loopPolicyMode = 'guided',
  historicalToolNames = [],
  onDecision = null,
} = {}) {
  const explicitToolFree = isToolFreeResponseRequest(userPrompt)
  const explicitReadOnly = hasEffectiveReadOnlyBoundary(userPrompt, previousUserPrompt)
    || (!executionRequired && classifySingleFileHtmlIntent(userPrompt, { intentMode }) === 'response')
  const capabilityMode = resolveChatCapabilityMode({ prompt, userPrompt, previousUserPrompt, intentMode, executionRequired, loopPolicyMode })
  const stableSpecs = stableUniqueSpecs(specs)
  const requiredNames = resolveRequiredChatToolNames({ userPrompt, previousUserPrompt, intentMode, executionRequired, specs: stableSpecs })
  const selectedNames = explicitToolFree ? new Set() : compactSelectedToolNames({
    stableSpecs, userPrompt, previousUserPrompt, intentMode, executionRequired,
    capabilityMode, explicitReadOnly, explicitToolFree, requiredNames, loopPolicyMode, historicalToolNames,
  })
  const selectedSpecs = stableSpecs.filter((spec) => selectedNames.has(toolName(spec)))
  const selectedToolNames = new Set(selectedSpecs.map(toolName))
  const intentToolNames = requiredNames ? [...requiredNames].sort().slice(0, 256) : []
  emitSelectionDecision(onDecision, {
    version: 1,
    capabilityMode,
    explicitReadOnly,
    intentToolNames,
    eligibleToolNames: stableSpecs.map(toolName).filter(Boolean).sort().slice(0, 256),
    selectedToolNames: [...selectedToolNames].sort().slice(0, 256),
    excludedTools: stableSpecs
      .map((spec) => toolName(spec))
      .filter((name) => name && !selectedToolNames.has(name))
      .map((name) => ({ name, stage: 'initial_disclosure',
        reason: explicitToolFree ? 'explicit_tool_free_constraint' : 'deferred_until_requested' }))
      .slice(0, 256),
  })
  return selectedSpecs
}
