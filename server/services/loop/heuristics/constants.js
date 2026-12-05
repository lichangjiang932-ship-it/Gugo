import fs from 'node:fs'
import path from 'node:path'

// ★ 从 200 提到 2000 并可配。200 轮对「读完一个中型项目再逐个文件改」
// 是够不到的:光探索就可能几十轮,真正动手改又是几十轮,
// 中间还要穿插验证。碰到上限时用户看到的是「做到一半停了」。
// 2000 是任何正常任务都碰不到、但仍能兜住死循环的量级。
//
// 作用范围：所有共享 tool-loop 回合（网页交互、Job、CLI Headless），
// 不只是 Job。
// 变量优先级：GUGO_MAX_ITERS > JOB_MAX_ITERS > 默认 2000。
// JOB_MAX_ITERS 是历史名称，行为完全保留；两个变量都无效（缺失、非数字、
// <=0）时回退默认值，不会因此悄悄收紧或放宽有效轮数。
export function resolveMaxIters(env = process.env) {
  const readPositive = (value) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null
  }
  const explicit = readPositive(env.GUGO_MAX_ITERS)
  if (explicit !== null) return explicit
  const legacy = readPositive(env.JOB_MAX_ITERS)
  return legacy !== null ? legacy : 2000
}

export const MAX_ITERS = resolveMaxIters()
export const DEFAULT_READ_CONCURRENCY = 8
export const MAX_READ_CONCURRENCY = 32

export function resolveReadConcurrency(env = process.env) {
  const parsed = Number(env?.GUGO_READ_CONCURRENCY)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_READ_CONCURRENCY
  return Math.min(MAX_READ_CONCURRENCY, Math.floor(parsed))
}

export const JOB_READ_CONCURRENCY = resolveReadConcurrency()
export const LOOP_POLICY_MODES = Object.freeze(['light', 'guided'])

export function normalizeLoopPolicyMode(value, env = process.env) {
  const direct = String(value ?? '').trim().toLowerCase()
  if (direct === 'light' || direct === 'guided') return direct
  const fromEnv = String(env?.GUGO_LOOP_POLICY ?? '').trim().toLowerCase()
  if (fromEnv === 'light' || fromEnv === 'guided') return fromEnv
  return 'guided'
}
export const ARTIFACT_DELIVERY_GUARD_MARKER = '[PERSISTED ARTIFACT DELIVERY REQUIRED]'
// A completion guard must actively recover the requested file instead of
// merely detecting that a model ignored the tool contract once. The runtime
// uses these attempts with a forced tool choice and persists the counter, so
// this remains bounded across restarts while giving weaker/local models enough
// room to repair malformed arguments after the first forced call.
export const MAX_ARTIFACT_DELIVERY_RETRIES = 4
export const EXECUTION_EVIDENCE_GUARD_MARKER = '[EXECUTION EVIDENCE REQUIRED]'
export const DIRECTORY_RESUME_GUARD_MARKER = '[VERIFIED DIRECTORY RESUME REQUIRED]'
export const AVAILABLE_TOOL_CAPABILITIES_MARKER = '[AVAILABLE TOOL CAPABILITIES]'
export const POST_MUTATION_VERIFICATION_GUARD_MARKER = '[POST-MUTATION VERIFICATION REQUIRED]'
export const PDF_LAYOUT_EXECUTION_CONTRACT_MARKER = '[PDF LAYOUT EXECUTION CONTRACT]'
export const PDF_LAYOUT_VERIFICATION_GUARD_MARKER = '[PDF LAYOUT VERIFICATION REQUIRED]'
export const PDF_LAYOUT_VERIFICATION_OK = 'PDF_LAYOUT_VERIFICATION_OK'
export const MAX_EXECUTION_EVIDENCE_RETRIES = 1
export const MAX_DIRECTORY_RESUME_RETRIES = 2
export const MAX_MUTATION_VERIFICATION_RETRIES = 2
export const MAX_PDF_LAYOUT_VERIFICATION_RETRIES = 2
export const MAX_DELIVERABLE_SELECTION_RETRIES = 2
export const MAX_SOURCE_HANDOFF_RETRIES = 1
export const MAX_LOCAL_HTML_DELIVERY_RETRIES = 4
export const ARTIFACT_RECOVERY_PHASE_DIAGNOSE = 'diagnose'
export const ARTIFACT_RECOVERY_PHASE_FORCE = 'force'
export const MAX_ARTIFACT_RECOVERY_DIAGNOSTIC_ROUNDS = 2
export const MAX_CAPABILITY_TOOL_NAMES = 256
export const DYNAMIC_EXECUTION_TOOL_NAMES = new Set([
  'list_directory', 'read_file', 'write_file', 'edit_file', 'multi_edit', 'apply_patch',
  'patch_file', 'bash_exec', 'run_command', 'run_project_check', 'git_status', 'git_diff',
])
export const DYNAMIC_MUTATION_TOOL_NAMES = new Set([
  'write_file', 'edit_file', 'multi_edit', 'apply_patch', 'patch_file', 'bash_exec', 'run_command',
])
export const PATCH_WRITE_TOOL_NAMES = new Set(['write_file', 'edit_file', 'patch_file', 'apply_patch'])
export const CAPABILITY_CONTROL_TOOL_NAMES = new Set([
  'load_skill', 'search_tools', 'Agent', 'manage_todos', 'reflect',
  'request_clarification', 'request_directory', 'set_deliverables', 'sleep_until',
])
export const DIRECTORY_AUTHORIZATION_WAIT_CLAIM = /(?:please\s+(?:choose|select|authorize|grant)[\s\S]{0,100}(?:directory|folder)|(?:i(?:'m| am)?\s+)?wait(?:ing)?[\s\S]{0,100}(?:authori[sz]ation|permission|directory|folder)|(?:directory|folder)[\s\S]{0,100}(?:authorization|permission)[\s\S]{0,100}(?:required|pending|choose|select|grant)|\u8bf7[\s\S]{0,40}(?:\u9009\u62e9|\u6388\u6743)[\s\S]{0,40}(?:\u76ee\u5f55|\u6587\u4ef6\u5939)|(?:\u76ee\u5f55|\u6587\u4ef6\u5939)[\s\S]{0,40}(?:\u6388\u6743|\u6743\u9650)[\s\S]{0,40}(?:\u8bf7\u6c42|\u7b49\u5f85|\u9009\u62e9|\u786e\u8ba4|\u9700\u8981|\u672a\u6388\u6743)|\u7b49\u5f85[\s\S]{0,40}(?:\u9009\u62e9|\u6388\u6743|\u76ee\u5f55|\u6587\u4ef6\u5939))/i
export const EXPLICIT_LOCAL_DIRECTORY_CONTEXT = /\[LOCAL PATH (?:ACCESS|REFERENCE)|\[VERIFIED LOCAL FILESYSTEM ACCESS\]|(?:^|[\s"'`])(?:[a-z]:[\\/]|\\\\[^\\\s]+\\[^\\\s]+|\/(?:home|users|workspace|mnt|tmp)\/)|(?:save|write|export).{0,40}(?:folder|directory|desktop)|(?:\u4fdd\u5b58|\u5199\u5165|\u5bfc\u51fa).{0,20}(?:\u76ee\u5f55|\u6587\u4ef6\u5939|\u684c\u9762)/im
export const MANAGED_ATTACHMENT_MARKER = /\[GUGO_MANAGED_ATTACHMENT\b|\[\u9644\u4ef6\s*:|attachment:\/\//i
export const LOCAL_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'patch_file',
  'multi_edit',
  'file_download',
  'browser_download',
  'image_transform',
  'media_transform',
  'pdf_transform',
  'archive_create',
  'archive_extract',
  'batch_rename',
])
export const PROJECT_SCOPE_TARGET = '<workspace>'
export const VERIFICATION_TOOLS = new Set([
  'read_file',
  'list_directory',
  'grep_code',
  'find_symbol',
  'list_imports',
  'lsp',
  'git_status',
  'git_diff',
  'run_project_check',
  'run_test',
  'image_info',
  'media_probe',
  'pdf_info',
  'pdf_text',
  'archive_list',
  'inspect_visual_artifact',
])
export const POWERSHELL_READ_ONLY_COMMAND = /\b(?:Get-Content|Get-FileHash|Get-ChildItem|Get-Item|Test-Path|Select-String|Measure-Object|Compare-Object)\b/i
export const POWERSHELL_MUTATION_COMMAND = /\b(?:Set-Content|Add-Content|Clear-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item|Set-Item|Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|Set-Acl|Start-Process|Invoke-Expression)\b|(?:^|[^>])>{1,2}(?!=)/i
export const PYTHON_INLINE_READ_EVIDENCE = /(?:\b(?:fitz|pymupdf)\.open\s*\(|\bImage\.open\s*\(|\bopen\s*\(|\b(?:zipfile\.)?ZipFile\s*\(|\bglob\.glob\s*\(|\bos\.(?:listdir|scandir|stat)\s*\(|\bos\.path\.(?:exists|isfile|getsize)\s*\(|\bPath\s*\([^)]*\)\.(?:exists|is_file|stat|read_text|read_bytes|glob|rglob|iterdir)\s*\(|\.read\s*\(|\.verify\s*\(|\b__version__\b|\bimportlib\.util\.find_spec\s*\()/i
export const PYTHON_INLINE_MUTATION = /(?:\bopen\s*\([^)]*(?:,\s*['"][^'"]*[wax+]|\bmode\s*=\s*['"][^'"]*[wax+])|\b(?:zipfile\.)?ZipFile\s*\([^)]*(?:,\s*['"][^'"]*[wax+]|\bmode\s*=\s*['"][^'"]*[wax+])|\bos\.open\s*\(|\.(?:write|writelines|writestr|extract|extractall|truncate|write_text|write_bytes|save|saveIncr|insert_text|insert_image|new_page|delete_page|touch|mkdir|unlink|rename|replace|chmod)\s*\(|\b(?:os\.(?:remove|unlink|rename|replace|mkdir|makedirs|rmdir|removedirs|chmod|utime|symlink|link)|shutil\.(?:copy|copy2|copyfile|move|rmtree|make_archive|unpack_archive)|subprocess\.|eval\s*\(|exec\s*\()|(?:^|[;\s])(?:remove|unlink|rename|replace)\s*\()/i
export const PYTHON_PATH_OPEN_MUTATION = /\.\s*open\s*\(\s*(?:mode\s*=\s*)?(['"])(?=[rwaxtb+u]*[wax+])[rwaxtb+u]+\1/i
export const PYTHON_PRINT_FILE_MUTATION = /\bprint\s*\([^;\r\n]{0,1000}\bfile\s*=/i
export const SCHEDULED_WAIT_INTENT = /\b(?:sleep|wait|wake|schedule|delay|follow[- ]?up|remind)\b|(?:\u7b49\u5f85|\u5ef6\u8fdf|\u5b9a\u65f6|\u5230\u65f6|\u5524\u9192|\u63d0\u9192|\u7a0d\u540e\u7ee7\u7eed)/i
export const CLARIFICATION_CAPABILITY_CONTEXT = /(?:tool(?:set|s)?|capabilit(?:y|ies)|runtime|environment|\u5de5\u5177(?:\u96c6|\u5217\u8868|\u80fd\u529b)?|\u8fd0\u884c\u65f6|\u73af\u5883)/i
export const EXPLICIT_TOOLSET_CONTEXT = /(?:tool(?:set|s)?|capabilit(?:y|ies)|\u5de5\u5177(?:\u96c6|\u5217\u8868|\u80fd\u529b)?)/i
export const CLARIFICATION_CAPABILITY_DENIAL = /(?:do(?:es)?\s+not\s+have|cannot|can't|lack(?:s|ing)?|missing|unavailable|not\s+available|limited|limitation|\u6ca1\u6709|\u7f3a\u5c11|\u4e0d\u5177\u5907|\u4e0d\u53ef\u7528|\u672a\u63d0\u4f9b|\u65e0\u6cd5|\u53d7\u9650|\u9650\u5236)/i
export const CODE_EXECUTION_CAPABILITY = /(?:code\s+execution|execute\s+code|run\s+(?:code|scripts?)|shell|terminal|command\s+execution|python|node\.?(?:js)?|\u4ee3\u7801\u6267\u884c|\u6267\u884c\u4ee3\u7801|\u8fd0\u884c\u4ee3\u7801|\u8fd0\u884c\u811a\u672c|\u547d\u4ee4\u884c|\u7ec8\u7aef|\u811a\u672c)/i
export const FILE_WRITE_CAPABILITY = /(?:file\s+(?:write|edit|modif|generat)|(?:write|edit|modify|generate|create).{0,24}(?:files?|documents?|images?|pdf|png|jpe?g)|document\s+generation|filesystem\s+write|\u6587\u4ef6\u5199\u5165|\u5199\u5165\u6587\u4ef6|\u5199\u6587\u4ef6|\u7f16\u8f91\u6587\u4ef6|\u4fee\u6539\u6587\u4ef6|\u6587\u4ef6\u751f\u6210|\u751f\u6210\u6587\u4ef6|\u4ea7\u7269\u751f\u6210|(?:\u7f16\u8f91|\u4fee\u6539|\u751f\u6210|\u521b\u5efa|\u5199\u5165).{0,16}(?:pdf|png|jpe?g|\u56fe\u50cf|\u56fe\u7247|\u6587\u6863|\u6587\u4ef6))/i
export const FILE_WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'multi_edit',
  'browser_download',
  'image_transform',
  'media_transform',
  'pdf_transform',
])
export const PDF_DOCUMENT_REFERENCE = /(?:\.pdf\b|\bpdf\b|application\/pdf)/i
export const PDF_LAYOUT_MUTATION_INTENT = /(?:write|fill|insert|overlay|edit|modify|create|generate|render|export|save|\u5199\u5165|\u586b\u5199|\u586b\u5165|\u53e0\u52a0|\u7f16\u8f91|\u4fee\u6539|\u751f\u6210|\u6e32\u67d3|\u5bfc\u51fa|\u4fdd\u5b58)/i
// Keep this allowlist deliberately narrow. A validator may use the dedicated
// layout name or the comprehensive validator name used by the artifact flow,
// but an arbitrary verify_*.py command must not become trusted evidence.
export const PDF_LAYOUT_VALIDATOR_COMMAND = /(?:^|[\s&|])(?:(?:"[^"]*(?:python(?:3)?|py)(?:\.exe)?")|(?:[^\s"]*[\\/])?(?:python(?:3)?|py)(?:\.exe)?)\s+(?:"(?:[^"]*[\\/])?(?:verify[_-]?pdf[_-]?layout|verify[_-]?comprehensive)\.py"|'(?:[^']*[\\/])?(?:verify[_-]?pdf[_-]?layout|verify[_-]?comprehensive)\.py'|(?:[^\s;&|]*[\\/])?(?:verify[_-]?pdf[_-]?layout|verify[_-]?comprehensive)\.py)(?=$|[\s;&|])/i
export const PATH_AUTHORIZATION_FAILURE_CODES = new Set([
  'ABSOLUTE_PATH_REQUIRED',
  'PATH_NOT_AUTHORIZED',
  'PATH_NOT_WRITABLE',
  'FILESYSTEM_WRITE_DENIED',
  'ATTACHMENT_READ_ONLY',
])
export const PERMISSION_CLARIFICATION = /(?:permission|authori[sz](?:e|ation)|access\s+(?:was\s+)?denied|grant\s+(?:write\s+)?access|\u6743\u9650|\u6388\u6743|\u8bbf\u95ee\u88ab\u62d2\u7edd|\u5f00\u653e\u8bbf\u95ee)/i
export const TOOL_AUTHORING_FAILURE_CODES = new Set([
  'missing_tool_name',
  'unknown_tool',
  'tool_arguments_invalid',
  'tool_arguments_validation_failed',
  'tool_call_parse_error',
])
export const FAILURE_RECOVERY_MARKER = '[TOOL FAILURE RECOVERY REQUIRED]'
export const FAILURE_RECOVERY_THRESHOLD = 2
export const EXECUTION_CONVERGENCE_MARKER = '[EXECUTION CONVERGENCE REQUIRED]'
export const REPEAT_CALL_GUARD_MARKER = '[REPEAT CALL GUARD]'
export const TOOL_FAILURE_STRATEGY_MARKER = '[TOOL FAILURE STRATEGY REQUIRED]'
export const MANAGED_ATTACHMENT_EXECUTION_MARKER = '[MANAGED ATTACHMENT EXECUTION CONTRACT]'
export const ADJACENT_ARTIFACT_REVISION_MARKER = '[ADJACENT ARTIFACT REVISION CONTRACT]'
export const ARTIFACT_SOURCE_DELIVERY_POLICY_MARKER = '[ARTIFACT SOURCE DELIVERY POLICY]'
export const DIRECT_EXECUTION_REQUIRED_MARKER = '[DIRECT EXECUTION REQUIRED]'
export const EXECUTION_CONVERGENCE_ROUND_THRESHOLD = 3
export const EXECUTION_CONVERGENCE_LIGHT_ROUND_THRESHOLD = 10
export const MAX_INSTALL_ATTEMPT_SIGNATURES = 24
export const PROBE_SCRIPT_PATH = /(?:^|[\\/])(?:[._-]?(?:inspect|probe|diagnos(?:e|tic)|debug[-_]?env|check[-_]?env|env[-_]?check|test[-_]?(?:import|dependency)))(?:[-_.0-9][^\\/]*)?\.(?:py|m?js|cjs|ts|ps1|sh|cmd|bat)$/i
export const PROBE_SCRIPT_REFERENCE = /(?:^|[\s"'`])(?:[^\s"'`;|&]*[\\/])?(?:[._-]?(?:inspect|probe|diagnos(?:e|tic)|debug[-_]?env|check[-_]?env|env[-_]?check|test[-_]?(?:import|dependency)))(?:[-_.0-9][^\s"'`;|&]*)?\.(?:py|m?js|cjs|ts|ps1|sh|cmd|bat)(?=$|[\s"'`;|&])/i
export const ENVIRONMENT_PROBE_COMMAND = /(?:\b(?:python(?:3)?|py|node)\b[^\r\n;&|]{0,80}(?:--version|-V\b|\s-c\s+)[^\r\n;&|]{0,240}(?:\bimport\b|find_spec|__version__|version)|\b(?:pip(?:3)?|python(?:3)?\s+-m\s+pip|py\s+-m\s+pip)\s+(?:show|list|check)\b|\b(?:npm|pnpm|yarn)\s+(?:list|ls|why)\b|\b(?:where(?:\.exe)?|which|Get-Command)\s+[^\r\n;&|]+)/i
export const NON_REFLECTIVE_FAILURE_CODES = new Set([
  'tool_execution_skipped',
  'tool_execution_superseded_by_steering',
  'tool_budget_exceeded',
  'tool_execution_outcome_unknown',
  'approval_denied',
  'hook_denied',
  'turn_cancelled',
  'execution_convergence_probe_blocked',
  'execution_convergence_install_blocked',
])

export const VISION_FEEDBACK_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
export const VISION_FEEDBACK_FORMAT_MIMES = Object.freeze({
  jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
})
export const VISION_FEEDBACK_EXT_MIMES = Object.freeze({
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
})

export function resolveVisionFeedbackMaxBytes() {
  const raw = Number(process.env.VISION_FEEDBACK_MAX_BYTES)
  return Number.isInteger(raw) && raw > 0 ? raw : 2 * 1024 * 1024
}

export function visionFeedbackMime(name, result) {
  const explicit = String(result?.imageMime || result?.image?.mimeType || '').toLowerCase()
  if (VISION_FEEDBACK_MIMES.has(explicit)) return explicit
  if (name === 'image_transform') {
    return VISION_FEEDBACK_FORMAT_MIMES[String(result?.format || '').toLowerCase()] || null
  }
  const extension = path.extname(String(result?.fullPath || result?.output_path || result?.path || '')).toLowerCase()
  return VISION_FEEDBACK_EXT_MIMES[extension] || null
}

export function stripLocalInternalFields(result) {
  if (!result || typeof result !== 'object') return result
  if (!('fullPath' in result) && !('imageMime' in result)) return result
  const next = { ...result }
  delete next.fullPath
  delete next.imageMime
  return next
}

/** Attach a bounded base64 image so the model can visually verify tool output. */
export async function attachVisionFeedback({ name, result, buffer = null }) {
  if (result?.ok !== true) return result
  const mimeType = visionFeedbackMime(name, result)
  if (!mimeType || !VISION_FEEDBACK_MIMES.has(mimeType)) return stripLocalInternalFields(result)
  const maxBytes = resolveVisionFeedbackMaxBytes()
  let bytes = buffer
  if (!bytes && result?.fullPath) {
    try {
      const stat = await fs.promises.stat(result.fullPath)
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return stripLocalInternalFields(result)
      bytes = await fs.promises.readFile(result.fullPath)
    } catch {
      return stripLocalInternalFields(result)
    }
  }
  const stripped = stripLocalInternalFields(result)
  if (!bytes || bytes.length <= 0 || bytes.length > maxBytes) return stripped
  return { ...stripped, image: { data: bytes.toString('base64'), mimeType, bytes: bytes.length } }
}
