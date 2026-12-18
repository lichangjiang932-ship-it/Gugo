import { DIRECTORY_REVIEW_GUARD_MARKER } from './heuristics/directoryReview.js'
import { modelAssistantHistoryMessage } from './runtimeState.js'

const CONTENT_READ_TOOL_NAMES = new Set([
  'read_file',
  'grep_code',
  'find_symbol',
  'list_imports',
  'pdf_info',
  'pdf_text',
  'inspect_visual_artifact',
  'read_artifact_source',
  'git_diff',
  'git_show',
  'git_log',
])

const FRAMEWORK_BRAND_NAMES = new Set([
  'node.js',
  'next.js',
  'vue.js',
  'nuxt.js',
  'react.js',
  'express.js',
  'three.js',
  'd3.js',
  'chart.js',
  'electron.js',
  'alpine.js',
  'solid.js',
  'svelte.js',
  'angular.js',
  'ember.js',
  'backbone.js',
  'meteor.js',
  'nest.js',
  'koa.js',
  'hono.js',
  'bun.js',
  'deno.js',
])

const CONCRETE_FILE_PATTERN = /(?:^|[\s"'`(（【《:])((?:[a-z]:[\\/]|\.\.?[\\/]|\/)?(?:[\p{L}\p{N}_@%+.-]+[\\/])*[\p{L}\p{N}_@%+.-]+\.(?:md|mdx|txt|json|ya?ml|toml|csv|xml|docx?|pptx?|xlsx?|pdf|html?|jsx?|tsx?|mjs|cjs|py|go|rs|java|sql|sh|ps1|css|ini|conf|log))(?=$|[\s"'`)）】》,.;:!?，。；：！？])/giu
const NAMED_PROJECT_DOC_PATTERN = /\b(README|CHANGELOG|LICENSE|CONTRIBUTING|Dockerfile|Makefile|package\.json|pyproject\.toml|tsconfig\.json)(?!\.[A-Za-z0-9_-])\b/gu
const INSPECTION_INTENT_PATTERN = /\b(?:read|summari[sz]e|explain|describe|analy[sz]e|inspect|review|check|verify|what(?:'s|\s+is|\s+does)|how\s+does|list|find|show|quote|compare|count)\b|(?:\u603b\u7ed3|\u6982\u62ec|\u5206\u6790|\u67e5\u770b|\u770b\u4e00?\u770b|\u770b\u4e0b|\u8bfb\u53d6|\u9605\u8bfb|\u68c0\u67e5|\u6838\u5b9e|\u89e3\u91ca|\u8bf4\u660e|\u5199\u4e86\u4ec0\u4e48|\u5185\u5bb9|\u54ea\u4e9b|\u591a\u5c11|\u5217\u51fa|\u68b3\u7406|\u5ba1\u67e5|\u5bf9\u6bd4)/iu
const PROJECT_OVERVIEW_PATTERN = /(?:(?:这个|当前|该|本)(?:项目|仓库|代码库|工程).{0,20}(?:做什么|干什么|是啥|架构|结构|介绍|说明|入口|模块|原理|怎么跑|怎么用))|(?:\b(?:what\s+does\s+this\s+(?:project|repo|repository|codebase)\s+do|explain\s+(?:the\s+|this\s+)?(?:project|repo|repository|codebase)(?:\s+architecture|\s+structure)?|overview\s+of\s+this\s+(?:project|repo|repository|codebase))\b)/iu

export const MAX_LOCAL_READ_EVIDENCE_RETRIES = 2

function stripNonFileNoise(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/https?:\/\/[^\s"'`)>]+/giu, ' ')
}

export function extractGroundedLocalFileReferences(text, { projectDirectory = '' } = {}) {
  const cleaned = stripNonFileNoise(text)
  if (!cleaned.trim()) return []
  const refs = []
  const seen = new Set()
  const addRef = (raw) => {
    const candidate = String(raw || '').trim()
    if (!candidate || candidate.length > 260) return
    const lower = candidate.toLowerCase()
    if (!/[\\/]/.test(candidate) && FRAMEWORK_BRAND_NAMES.has(lower)) return
    if (!seen.has(lower)) {
      seen.add(lower)
      refs.push(candidate)
    }
  }
  if (INSPECTION_INTENT_PATTERN.test(cleaned)) {
    for (const match of cleaned.matchAll(CONCRETE_FILE_PATTERN)) {
      addRef(match[1])
      if (refs.length >= 6) break
    }
    if (refs.length < 6) {
      for (const match of cleaned.matchAll(NAMED_PROJECT_DOC_PATTERN)) {
        addRef(match[1])
        if (refs.length >= 6) break
      }
    }
  }
  if (refs.length === 0 && Boolean(String(projectDirectory || '').trim()) && PROJECT_OVERVIEW_PATTERN.test(cleaned)) {
    refs.push('project workspace files')
  }
  return refs
}

export function hasLocalReadEvidenceInConversation(messages = []) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object') continue
    if (message.role === 'tool') {
      const name = String(message.name || '').trim()
      if (!CONTENT_READ_TOOL_NAMES.has(name)) continue
      try {
        const parsed = JSON.parse(String(message.content || '{}'))
        if (parsed && typeof parsed === 'object' && parsed.ok !== false) return true
      } catch {
        // Ignore unparseable tool output.
      }
      continue
    }
    if (message.role === 'system' || message.role === 'user') {
      const text = typeof message.content === 'string' ? message.content : ''
      if (/\[MENTIONED CONTEXT\]/u.test(text)) return true
      if (text.includes('Tool: read_file') && text.includes('Access succeeded: yes') && text.includes('Content extracted: yes')) {
        return true
      }
    }
  }
  return false
}

export function resolveLocalReadEvidenceRequirement({
  job,
  activeToolSpecs = [],
  explicitToolFree = false,
  requiresExecutionEvidence = false,
  requiresPersistedArtifact = false,
  requiresRepresentativeRead = false,
  projectDirectory = '',
  userText = '',
  messages = [],
} = {}) {
  if (job?.origin !== 'chat') return { required: false, targets: [] }
  if (explicitToolFree || requiresExecutionEvidence || requiresPersistedArtifact || requiresRepresentativeRead) {
    return { required: false, targets: [] }
  }
  const hasContentReadTool = (Array.isArray(activeToolSpecs) ? activeToolSpecs : []).some((spec) => (
    CONTENT_READ_TOOL_NAMES.has(String(spec?.function?.name || '').trim())
  ))
  if (!hasContentReadTool) return { required: false, targets: [] }
  if (hasLocalReadEvidenceInConversation(messages)) return { required: false, targets: [] }
  const targets = extractGroundedLocalFileReferences(userText, { projectDirectory })
  return { required: targets.length > 0, targets }
}

export function buildLocalReadEvidencePrompt(targets = [], locale = 'zh') {
  const list = targets.slice(0, 4).join(', ')
  if (locale === 'en') {
    return `The user asked about local files (${list}), but no content-reading tool has succeeded yet. Listing directories or running shell commands is not file-content evidence. Call read_file or grep_code now to inspect the actual content before answering. Do not guess or fabricate contents; if a file does not exist or cannot be read, report the actual tool error.`
  }
  return `用户询问了本地文件或项目内容（${list}），但本轮尚未通过内容读取工具获取真实文件内容（仅列目录或跑命令不算读文件内容）。请先调用 read_file 或 grep_code 读取真实内容后再作答，切勿猜测或编造；如文件不存在或读取失败，请如实报告工具错误。`
}

async function requireNativeRepresentativeRead(s, i, returnedToolCalls) {
  if (!(i.modelResult?.nativeContent || i.modelResult?.providerReplay)
    || !s.requiresRepresentativeRead || s.hasSuccessfulRepresentativeRead || returnedToolCalls.length > 0) return null
  if (i.modelResult.content) s.convo.push(modelAssistantHistoryMessage(i.modelResult.content, i.modelResult))
  s.modelInvocation = null
  s.restoredModelInvocation = null
  if (s.iter + 1 >= s.maxIters) {
    const result = await s.finishIncomplete({
      text: s.locale === 'zh' ? '项目审查尚未完成：还没有成功读取代表性文件。' : 'Project review is incomplete: representative files have not been read successfully.',
      reason: 'directory_review_evidence_missing', code: 'DIRECTORY_REVIEW_EVIDENCE_MISSING',
      missingRequirements: ['representative_file_read'], steeringLeaseId: i.steeringLeaseId,
    })
    return result.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: result }
  }
  s.representativeReadsInjected = true
  s.convo.push({ role: 'system', content: [
    DIRECTORY_REVIEW_GUARD_MARKER,
    'A directory listing is discovery evidence only; no representative file has been read successfully.',
    'Use a real native read_file function call before completing this review. Do not claim completion from the listing.',
    `Representative read arguments (data): ${JSON.stringify(s.representativeReadCalls.map((call) => call.function?.arguments || '{}'))}`,
  ].join(' ') })
  await s.persistTurn({ boundary: 'native-directory-review-evidence' })
  await s.steeringController.acknowledge(i.steeringLeaseId)
  i.steeringLeaseId = null
  return { kind: 'continue' }
}

async function enforceLocalReadEvidenceGate(s, i, returnedToolCalls) {
  if (!s.requiresLocalReadEvidence
    || returnedToolCalls.length > 0
    || hasLocalReadEvidenceInConversation(s.convo)) {
    return null
  }
  s.modelInvocation = null
  s.restoredModelInvocation = null
  const retries = Number(s.localReadEvidenceRetries || 0)
  if (s.iter + 1 >= s.maxIters || retries >= MAX_LOCAL_READ_EVIDENCE_RETRIES) {
    const result = await s.finishIncomplete({
      text: s.locale === 'en'
        ? 'Could not answer reliably: no referenced local file content was read.'
        : '尚未读取所提及的本地文件真实内容，已拒绝基于猜测作答。',
      reason: 'local_read_evidence_missing',
      code: 'LOCAL_READ_EVIDENCE_MISSING',
      missingRequirements: ['local_file_read'],
      steeringLeaseId: i.steeringLeaseId,
    })
    return result.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: result }
  }
  s.localReadEvidenceRetries = retries + 1
  s.convo.push({
    role: 'system',
    content: buildLocalReadEvidencePrompt(s.localReadEvidenceTargets, s.locale),
  })
  await s.persistTurn({ boundary: 'local-read-evidence-required' })
  await s.steeringController.acknowledge(i.steeringLeaseId)
  i.steeringLeaseId = null
  return { kind: 'continue' }
}

export async function applyReadEvidenceGuards(s, i, returnedToolCalls) {
  const representativeRead = await requireNativeRepresentativeRead(s, i, returnedToolCalls)
  if (representativeRead) return representativeRead
  const localReadGate = await enforceLocalReadEvidenceGate(s, i, returnedToolCalls)
  if (localReadGate) return localReadGate
  if (s.requiresRepresentativeRead
    && !s.hasSuccessfulRepresentativeRead
    && !s.representativeReadsInjected
    && returnedToolCalls.length === 0
    && s.iter + 1 < s.maxIters) {
    s.representativeReadsInjected = true
    s.convo.push({
      role: 'system',
      content: [
        DIRECTORY_REVIEW_GUARD_MARKER,
        'The previous answer tried to finish from a directory listing alone, so it was discarded.',
        'The runtime is now reading representative documentation, configuration, and entrypoint files through the authorized read_file tool.',
        'Base the next answer on the returned file contents and report any concrete read errors truthfully.',
      ].join(' '),
    })
    i.modelResult = { ...i.modelResult, content: '', toolCalls: s.representativeReadCalls }
  }
  return null
}
