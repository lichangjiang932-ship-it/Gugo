import { SIDE_EFFECT_OUTCOME_UNKNOWN, sideEffectRecoveryBlock } from '../sideEffectExecutionLedger.js'
import { isFileArtifactTool } from '../artifactIntent.js'
import { VERIFICATION_TOOLS, isCommandExecutionTool, toolNameFromSpec } from '../toolLoopHeuristics.js'
import { resolvePptxRepairToolCall } from '../pptxRepairArguments.js'
import { PPTX_FULL_AUTHORING_PARAMETERS } from '../builtinArtifactToolSpecs.js'
import { PPTX_ELEMENT_SCHEMA } from '../pptxArtifactContract.js'
import { validateToolCall } from '../../utils/toolCallArguments.js'
import { knownFailedSideEffectOutcome } from './sideEffectExecution.js'
import { normalizeToolError } from '../../utils/toolCallHarness.js'
/** Current-user tool prohibitions do not erase already confirmed or unknown effects. */
export function toolFreeResponseError(state, context) {
  if (!state.explicitToolFree) return null
  const unknown = context.resumedExecutingSideEffect || (context.call.checkpointStatus === 'executing'
    && context.call.checkpointReadOnly !== true && !context.resumedPreparedSideEffect)
  return unknown ? {
    ok: false, code: 'tool_execution_outcome_unknown', retryable: false, requiresUserVerification: true,
    error: 'A previously executing operation requires independent verification; no tool was replayed.',
    policyCauseCode: 'explicit_tool_free_constraint',
  } : {
    ok: false, denied: true, policyDenied: true, code: 'explicit_tool_free_constraint', retryable: false,
    error: state.locale === 'zh' ? '用户明确要求本轮不调用工具，已拒绝该提案，未执行。'
      : 'The current user explicitly requested a tool-free response. This proposal was rejected without execution.',
  }
}

/**
 * Terminal authority outcomes cannot be converted into another model/tool attempt.
 *
 * A user's refusal ends the turn (absorbRefusedToolStop decides how, and lets a
 * note written with it steer the model on). A permission rule/hook refusal is a
 * tool result the model reads and works around. What nobody decided (expiry, a
 * missing per-call approval, a broken authorization system), cancellation and
 * unknown side effects end the turn.
 */
export function toolStopBoundary(result, toolCallId = null) {
  if (!result) return null
  const code = String(result.code || '')
  if (result.requiresUserVerification === true || ['SIDE_EFFECT_OUTCOME_UNKNOWN', 'tool_execution_outcome_unknown'].includes(code)) {
    return { kind: 'unknown', code: 'SIDE_EFFECT_OUTCOME_UNKNOWN', error: result.error, toolCallId }
  }
  if (result.ok === true) return null
  if (result.cancelled === true || ['turn_cancelled', 'cancelled'].includes(code)) {
    return { kind: 'cancelled', code: 'turn_cancelled', error: result.error, toolCallId }
  }
  if (result.goalPlanBlocked === true) return null
  if (result.deniedByUser === true || code === 'approval_denied') {
    // The rest of this batch is skipped so the user is not asked again about
    // calls planned before their answer.
    return { kind: 'refused', code: 'approval_denied', reason: 'approval_denied' }
  }
  if (result.expired === true) return { kind: 'denied', code: 'approval_expired', reason: 'approval_expired' }
  if (result.approvalRequired === true || code === 'approval_required') {
    return { kind: 'denied', code: 'approval_required', reason: 'approval_required' }
  }
  if (result.authorizationFailure === true && result.retryable === false) {
    return { kind: 'denied', code: code || 'approval_system_failed', reason: 'tool_authorization_unavailable' }
  }
  // Policy, hook and mode refusals: an ordinary failed result. Each later call
  // is checked on its own, and the loop guard bounds repeated identical attempts.
  return null
}

/**
 * Consecutive policy-refused rounds after which the turn stops and waits for the
 * user. One goes back to the model; a second in a row means it is proposing what
 * the policy keeps declining. (A third identical proposal would also trip the
 * repeat-call guard, which reports a less accurate no-progress stop.)
 */
export const MAX_CONSECUTIVE_REFUSED_ROUNDS = 2

/** A policy, hook or mode refusal, in the shape a terminal stop needs. */
export function policyRefusal(result) {
  if (!result || result.ok === true) return null
  const code = String(result.code || '')
  if (!(result.denied === true || result.policyDenied === true || code === 'hook_denied')) return null
  if (result.deniedByUser === true) return null
  const reason = ['explicit_read_only_constraint', 'explicit_tool_free_constraint', 'tool_disabled_by_config'].includes(code)
    ? code : 'tool_permission_denied'
  return { kind: 'refused', code: code || 'tool_permission_denied', reason }
}

/**
 * What a refused round means, as in Claude Code:
 *
 * - The user declining a call stops the turn and waits for them ("what should
 *   be done instead?"). Nothing in the batch after it runs or is asked about.
 *   If the user wrote a note with the refusal, it is already queued as steering,
 *   and the terminal path defers to it: the model reads the refusal and the note
 *   together and carries on from there.
 * - A permission rule, hook or mode refusing every call in a round goes back to
 *   the model, which can work around it. Repeated rounds of that with nothing
 *   succeeding in between end the turn instead of asking forever.
 */
export function absorbRefusedToolStop(state) {
  const i = state.iteration
  const calls = Array.isArray(i.toolCalls) ? i.toolCalls : []
  if (!i.toolStop && calls.length > 0) {
    const refusals = calls.map((call) => policyRefusal(call.checkpointResult))
    if (refusals.every(Boolean)) i.toolStop = refusals[0]
  }
  const stop = i.toolStop
  if (stop?.kind !== 'refused') return false
  if (stop.code === 'approval_denied') {
    stop.kind = 'denied'
    return false
  }
  state.consecutiveRefusedRounds = (Number(state.consecutiveRefusedRounds) || 0) + 1
  if (state.consecutiveRefusedRounds >= MAX_CONSECUTIVE_REFUSED_ROUNDS) {
    stop.kind = 'denied'
    return false
  }
  i.toolStop = null
  return true
}

export async function finishToolStop(state) {
  const stop = state.iteration.toolStop
  await state.persistTurn()
  if (stop.kind === 'unknown') {
    throw sideEffectRecoveryBlock(SIDE_EFFECT_OUTCOME_UNKNOWN,
      stop.error || 'Verify the previous operation before continuing.', { toolCallId: stop.toolCallId })
  }
  if (stop.kind === 'cancelled') {
    throw Object.assign(new Error(stop.error || 'Turn cancelled'), { name: 'AbortError', code: 'turn_cancelled' })
  }
  state.checkpointCalls = null
  const terminal = await state.finishIncomplete({ code: stop.code, reason: stop.reason,
    retryable: false, manualRetryable: true, steeringLeaseId: state.iteration.steeringLeaseId })
  return terminal?.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: terminal }
}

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
    for (let index = 0; index < run.length - 1; index += 1) terms.add(run.slice(index, index + 2))
  }
  for (const [canonical, triggers] of TOOL_SEARCH_BILINGUAL_ALIASES) {
    if (!triggers.some((trigger) => normalizedQuery.includes(trigger))) continue
    terms.add(canonical)
    for (const token of canonical.split('_')) if (token.length >= 2) terms.add(token)
  }
  return [...terms]
}

export function toolSearchScore(spec, query) {
  const name = String(spec?.function?.name || '').trim().toLowerCase()
  const description = String(spec?.function?.description || '').trim().toLowerCase()
  const normalizedQuery = String(query || '').trim().toLowerCase()
  if (!name || !normalizedQuery) return 0
  if (normalizedQuery.startsWith('select:')) {
    return normalizedQuery.slice(7).split(/[\s,]+/u).filter(Boolean).includes(name) ? 200 : 0
  }
  const compactQuery = normalizedQuery.replace(/[\s-]+/gu, '_')
  let score = name === compactQuery ? 100 : name.includes(compactQuery) ? 50 : 0
  for (const term of extractToolSearchTerms(normalizedQuery)) {
    if (term.length < 2) continue
    if (name.includes(term)) score += 12
    else if (description.includes(term)) score += 3
  }
  return score
}

export function activateSearchedTools(s, outcome, executedCall) {
  if (executedCall?.name !== 'search_tools' || outcome.result?.ok !== true) return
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
    ok: true, query,
    matches: matches.map(({ spec, name }) => ({
      name, description: String(spec?.function?.description || '').trim().slice(0, 500), activated: activeNames.has(name),
    })),
    activatedToolNames: activated,
  }
  if (!activated.length) return
  s.availableVerificationToolNames = s.activeToolSpecs.map(toolNameFromSpec)
    .filter((name) => VERIFICATION_TOOLS.has(name) || isCommandExecutionTool(name))
  s.iteration.deferredPostBatchMessages.push({
    role: 'system',
    content: `[AUTHORIZED TOOL SEARCH RESULT] The host activated these already-authorized tools for the next response: ${activated.join(', ')}. Use only the supplied schemas and continue the original task; activation does not grant approval for execution.`,
  })
}

export function preparePptxRepairToolInput(s, call) {
  try {
    const resolved = resolvePptxRepairToolCall(call, {
      userId: s.job?.userId,
      sessionId: s.job?.origin === 'chat' ? s.job.sessionId || s.approvalSessionId : null,
      turnId: s.job?.id,
    })
    if (resolved !== call) Object.assign(call, resolved)
    return null
  } catch (error) {
    if (error?.unsafeToReplay) throw error
    return normalizeToolError(error)
  }
}

export function withNativePptxPreflightReceipt(error, normalized) {
  const known = knownFailedSideEffectOutcome(error)
  return known?.pptx_preflight ? { ...normalized, hint: known.hint, pptx_preflight: known.pptx_preflight } : normalized
}

export function pptxExecutionInputError(name, args, locale = 'zh') {
  if (name !== 'create_pptx') return null
  const issue = validateToolCall({ name, args }, [{ function: { name, parameters: PPTX_FULL_AUTHORING_PARAMETERS } }])
  if (!issue) return null
  if (['repair_from_tool_call_id', 'base_digest', 'edits'].some((key) => Object.hasOwn(args || {}, key))) {
    return {
      ...issue,
      hint: 'Executable PPT input must contain complete native slides. Repair envelopes are expanded before pre-tool hooks; hooks and approvals must preserve complete authoring arguments, not reintroduce a short repair.',
    }
  }
  return refinePptxAuthoringIssue(issue, args, locale)
}

function refinePptxAuthoringIssue(issue, args, locale) {
  if (!Array.isArray(issue.issues)) return issue
  const hints = new Set(['Correct only the reported fields using the native authoring schema. Preserve all required words, fonts, styles and slide count.'])
  const issues = issue.issues.flatMap((message) => {
    const match = message.match(/^(\$\.slides\[(\d+)\]\.elements\[(\d+)\])(?:\.|\s|$)/u)
    if (!match) return [message]
    const element = args?.slides?.[Number(match[2])]?.elements?.[Number(match[3])]
    const schema = PPTX_ELEMENT_SCHEMA.oneOf.find((branch) => branch.properties.type.const === element?.type)
    if (!schema) return [message]
    const detail = validateToolCall({ name: 'create_pptx', args: element }, [{ function: { name: 'create_pptx', parameters: schema } }])
    if (!detail) return [message]
    if (element.type === 'shape' && !Object.hasOwn(element, 'shape')) {
      hints.add(`type="shape" requires an explicit shape value: ${schema.properties.shape.enum.join(', ')}. Choose the intended shape; no default is inferred.`)
    }
    if (element.type === 'shape' && Object.hasOwn(element, 'text')) {
      hints.add('type="shape" does not accept text. Omit an unintended empty text field; preserve any intended non-empty words in a separate editable type="text" element.')
    }
    return Array.isArray(detail.issues) ? detail.issues.map((entry) => entry.replace(/^\$/u, match[1])) : [message]
  }).slice(0, 8)
  return {
    ...issue, issues,
    error: locale === 'zh' ? `工具参数校验失败：${issues.join('；')}` : `Tool argument validation failed: ${issues.join('; ')}`,
    hint: [...hints].join(' '),
  }
}
