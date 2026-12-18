import { normalizeTurnLocale } from '../../../shared/turnLocale.js'
import { FINAL_ANSWER_AUDIT_CODE as AUDIT } from '../../../shared/finalAnswerAuditCodes.js'

const HAN_TEXT = /[\u3400-\u9fff]/u
const HAN_CHARACTER = /[\u3400-\u9fff]/gu
const EAST_ASIAN_TERMINAL_MARKER = /[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/u
const LATIN_WORD = /[A-Za-z]+(?:'[A-Za-z]+)?/gu
const ENGLISH_PROSE_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'if', 'in', 'is',
  'it', 'not', 'of', 'on', 'or', 'please', 'retry', 'should', 'still', 'than',
  'that', 'the', 'then', 'this', 'to', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'will', 'with', 'you', 'your',
])
const LATIN_TEXT = /\p{Script=Latin}/u

function containsEnglishProseSegment(text) {
  return String(text || '').split(/[\n\u3002\uff01\uff1f!?]+/u).some((segment) => {
    const words = segment.match(LATIN_WORD) || []
    if (words.length < 4) return false
    const proseWords = words.reduce((count, word) => (
      count + (ENGLISH_PROSE_WORDS.has(word.toLowerCase()) ? 1 : 0)
    ), 0)
    if (proseWords < 2) return false
    const latinLetters = words.join('').length
    const hanCharacters = (segment.match(HAN_CHARACTER) || []).length
    return latinLetters > Math.max(12, hanCharacters * 2)
  })
}

function localizedReason(locale, reason, fallback) {
  const value = String(reason || '').trim()
  if (normalizeTurnLocale(locale) === 'zh') {
    return HAN_TEXT.test(value) ? value : fallback.zh
  }
  return value && !EAST_ASIAN_TERMINAL_MARKER.test(value) ? value : fallback.en
}

/** Pick the zh/en variant for a loop phase state. Keeps host-authored tool
 *  results in the turn locale instead of hardcoding one language. */
export function localizeForState(state, zh, en) {
  return state?.locale === 'zh' ? zh : en
}

export function localizedTerminalModelText(locale, value, { strictLocale = false } = {}) {
  const text = String(value || '').trim()
  if (!text) return text
  if (normalizeTurnLocale(locale) === 'zh') {
    return strictLocale && (!HAN_TEXT.test(text) || containsEnglishProseSegment(text)) ? '' : text
  }
  if (EAST_ASIAN_TERMINAL_MARKER.test(text)) return ''
  // A vocabulary whitelist cannot identify English: it also drops legitimate
  // short replies and technical terms. Preserve Latin-script explanations;
  // the host's structured status, not this prose, decides task completion.
  return strictLocale && !LATIN_TEXT.test(text) ? '' : text
}

const COPY = Object.freeze({
  zh: Object.freeze({
    approval_denied: '你拒绝了这次操作，已停下等你决定。已完成的部分都保留着——告诉我接下来该怎么做。',
    approval_required: '本次操作还需要逐次审批，本轮已停止。请完成审批后再继续。',
    approval_expired: '审批已过期，本轮已停止。已有结果仍保留；请重新确认后再继续。',
    tool_permission_denied: '当前权限策略禁止此操作，本轮已停止。请核对权限后再继续。',
    tool_authorization_unavailable: '无法安全核实工具的授权身份或状态，本轮已停止，未继续执行。请修复授权状态后再重试。',
    explicit_read_only_constraint: '当前任务明确要求只读，修改操作未执行，本轮已停止。已有检查结果仍保留；如需修改，请明确授权新任务。',
    explicit_tool_free_constraint: '用户要求本轮仅回复、不调用工具。工具提案未执行，本轮已停止；已有结果仍保留。',
    tool_disabled_by_config: '所需工具已在配置中禁用，本轮已停止，操作未执行。请核对工具配置后再继续。',
    goal_plan_approval_required: '目标计划尚未获人工批准，新的副作用操作未执行。请批准计划后继续。',
    goal_plan_changed: '目标计划在本轮开始后发生变化，旧操作未执行。请核对当前计划后开启新一轮。',
    goal_plan_state_unavailable: '无法核实当前目标计划的批准状态，新的副作用操作未执行。请在状态可用后重试。',
    artifact_delivery_not_converged: '任务尚未完成：所需文件未能成功生成并通过验证，因此未作为最终交付。请重试以继续。',
    artifact_format_policy_blocked: '这份文件需要一项被安全策略禁止的内容（例如页面背景所需的那个部分），重新生成同类文件也过不了校验，因此没有交付。可以改成不含该效果的版本，或者告诉我这项限制可以放宽到什么程度。',
    deliverable_selection_missing: '文件已生成，但最终交付文件的选择未能收敛。未验证文件和中间文件均未附加到回答中。请重试以继续。',
    directory_resume_not_converged: '目录权限已经授予，但模型恢复后仍重复请求同一授权，且没有执行原任务。本轮未标记为完成。请重试以继续。',
    empty_model_response: '模型未返回可显示内容，本次任务未完成。请重试，或检查当前模型配置。',
    execution_budget_exhausted: '任务预算已用尽，但仍有工作未完成。请从当前检查点重试以继续。',
    plan_response_invalid: '模型返回的工具调用不符合当前步骤的要求。为避免误操作，未执行本批调用。',
    execution_evidence_missing: '任务尚未完成：还没有取得符合本次修改目标的实际执行证据。请重试，或切换到支持工具调用的模型。',
    external_application_window: '已启动外部应用程序，但应用窗口内的操作无法由宿主自动验证。请确认外部应用状态后再继续。',
    final_answer_evidence_contradiction: '回答草稿中的完成或验证断言与本轮真实工具回执矛盾，系统已拦截输出。请重试或检查具体失败项。',
    final_answer_evidence_review_missing: '最终回答尚未通过执行证据一致性检查，因此本轮未标记为完成。请重试以继续。',
    iteration_limit_reached: ({ maxIterations }) => `已达到 ${maxIterations} 轮工具调用上限，任务尚未完成。请重试以继续。`,
    local_html_delivery_validation_failed: '网页文件已写入并保留，但尚未通过资源完整性验证，因此未作为已完成文件交付。请重试以继续自动修复。',
    model_call_interrupted: '模型调用在返回完整结果前中断，本次任务尚未完成。请重试以继续。',
    model_not_loaded: '当前模型尚未在提供方加载或已被卸载，本次任务无法继续。请在模型服务中重新加载或切换模型后重试。',
    model_request_outcome_unknown: '模型请求的最终结果无法确认，本次任务尚未完成。请先检查当前状态，再决定是否重试。',
    pdf_layout_verification_missing: '文件已生成，但尚未通过目标页、非目标页、文本边界和逐页渲染的 PDF 布局验证，因此未标记为完成。请重试以继续。',
    recovery_blocked: '运行环境恢复未成功，本次任务尚未完成。请修复环境问题后重试。',
    reasoning_runaway: '模型推理超过安全上限，任务已停止。请重试，或换用更适合执行工具任务的模型。',
    side_effect_outcome_unknown: '外部操作是否已经执行无法确认。请先核验目标状态，避免重复执行。',
    task_verification_repair_exhausted: '项目验证多次失败，自动修复已停止，本次任务尚未完成。请查看结构化验证详情，修复问题后手动重试。',
    requested_project_check_missing: '所需项目检查还有未确认的结果，本次任务仍未完成。已确认的结果保留，请查看尚缺的检查。',
    task_verification_repair_pending: '修改尚未通过完整的项目验证，本次任务仍未完成。请查看结构化验证详情，并重新运行相关检查。',
    tool_no_progress: '工具执行连续没有产生新的有效进展，本次任务已停止。请调整方法后重试。',
    turn_incomplete: '任务尚未完成。请重试以继续。',
    post_mutation_verification_missing: Object.freeze({
      available: '修改已成功写入并保留，可在文件栏查看；但尚未通过读回、差异检查或项目检查，因此仍标记为待验证。请重试以继续验证。',
      unavailable: '修改已成功写入并保留，可在文件栏查看；当前没有可用的验证工具，因此仍无法确认验证通过。',
    }),
  }),
  en: Object.freeze({
    approval_denied: 'You declined this operation, so I stopped here. Everything done so far is kept — tell me what to do instead.',
    approval_required: 'This operation still needs per-call approval, so this turn stopped. Approve it before continuing.',
    approval_expired: 'Approval expired, so this turn stopped. Confirmed results were retained; confirm again before continuing.',
    tool_permission_denied: 'The current permission policy forbids this operation, so this turn stopped. Review the permissions before continuing.',
    tool_authorization_unavailable: 'The tool authorization identity or state could not be verified safely. This turn stopped without further execution; repair authorization before retrying.',
    explicit_read_only_constraint: 'The current task explicitly requires read-only work. No mutation ran and this turn stopped. Inspection results were retained; explicitly authorize a new task to make changes.',
    explicit_tool_free_constraint: 'The user requested a tool-free reply. No proposed tool ran and this turn stopped; existing results were retained.',
    tool_disabled_by_config: 'The required tool is disabled in the configuration. This turn stopped without executing the operation; review the tool configuration before continuing.',
    goal_plan_approval_required: 'The goal plan needs human approval before new side effects can execute. Approve the plan, then continue.',
    goal_plan_changed: 'The goal plan changed after this turn started. The obsolete operation was not executed; review the current plan and start a new turn.',
    goal_plan_state_unavailable: 'The current goal approval state could not be verified. No new side effect was executed; retry after the state is available.',
    artifact_delivery_not_converged: 'The task is incomplete because the required file was not successfully generated and verified, so it was not delivered. Retry to continue.',
    artifact_format_policy_blocked: 'The file needs a part the artifact safety policy forbids — the one a page background requires, for instance — so regenerating the same kind of file cannot pass validation and it was not delivered. Deliver a version without that effect, or tell me how far that limit can move.',
    deliverable_selection_missing: 'Files were created, but final deliverable selection did not converge. No unverified or intermediate files were attached to the answer. Retry to continue.',
    directory_resume_not_converged: 'Directory access was granted, but after resuming the model requested the same authorization again without executing the original task. This turn was not marked complete. Retry to continue.',
    empty_model_response: 'The model returned no displayable content, so this task is incomplete. Retry, or check the current model configuration.',
    execution_budget_exhausted: 'The task budget is exhausted with work still incomplete. Retry from the current checkpoint to continue.',
    plan_response_invalid: 'The proposed tools did not match this step. The batch was not executed.',
    execution_evidence_missing: 'The task is incomplete because there is no execution evidence for the requested change. Retry, or switch to a model that supports tool calls.',
    external_application_window: 'An external application was launched, but actions inside its window cannot be automatically verified. Confirm its state before continuing.',
    final_answer_evidence_contradiction: 'The draft answer contradicted observed tool execution or verification receipts and was withheld. Retry or inspect the failing check.',
    final_answer_evidence_review_missing: 'The final answer did not pass the execution-evidence consistency review, so this turn was not marked complete. Retry to continue.',
    iteration_limit_reached: ({ maxIterations }) => `The ${maxIterations}-round tool-call limit was reached before the task completed. Retry to continue.`,
    local_html_delivery_validation_failed: 'The web files were written and preserved, but they did not pass resource-integrity validation and were not delivered as completed files. Retry to continue automatic repair.',
    model_call_interrupted: 'The model call ended before returning a complete result, so this task is incomplete. Retry to continue.',
    model_not_loaded: 'The selected model is not currently loaded on the provider. Reload or switch models, then retry.',
    model_request_outcome_unknown: 'The final outcome of the model request cannot be confirmed, so this task is incomplete. Check the current state before deciding whether to retry.',
    pdf_layout_verification_missing: 'The file was generated, but its PDF layout has not passed target-page, non-target-page, text-boundary, and per-page rendering validation, so it was not marked complete. Retry to continue.',
    recovery_blocked: 'Runtime recovery did not succeed, so this task is incomplete. Repair the environment issue and retry.',
    reasoning_runaway: 'Model reasoning exceeded the safe limit, so the task was stopped. Retry, or use a model better suited to tool execution.',
    side_effect_outcome_unknown: 'Whether the external operation ran cannot be confirmed. Verify the target state first to avoid running it twice.',
    task_verification_repair_exhausted: 'Project verification failed repeatedly and automatic repair stopped, so this task is incomplete. Review the structured verification details, repair the issue, and retry manually.',
    requested_project_check_missing: 'A requested project check still lacks a passing result. Confirmed results were kept; see the remaining check.',
    task_verification_repair_pending: 'The changes have not passed complete project verification, so this task remains incomplete. Review the structured verification details and rerun the relevant checks.',
    tool_no_progress: 'The task stopped after making no progress across repeated tool execution. Change the approach and retry.',
    turn_incomplete: 'The task is incomplete. Retry to continue.',
    post_mutation_verification_missing: Object.freeze({
      available: 'The changes were written and preserved and are visible in the file panel, but readback, diff, or project checks have not passed, so they remain unverified. Retry to continue verification.',
      unavailable: 'The changes were written and preserved and are visible in the file panel, but no verification tool is currently available, so completion cannot be confirmed.',
    }),
  }),
})

const AUDIT_EXPLANATIONS = new Map([
  [AUDIT.contradictedTests, ['最近一次对应检查没有通过，不能把它报告为成功。', 'The matching check failed. Its result cannot be reported as a pass.']],
  [AUDIT.unverifiedTests, ['没有与所述检查范围相符的通过记录。请核对实际执行的检查和未验证的部分。', 'There is no matching passing result for the claimed scope. Check which steps actually ran.']],
  [AUDIT.unverifiedFileMutation, ['没有与所述文件相符的写入记录，不能确认该文件已修改。', 'No recorded write matches the claimed file change.']],
  [AUDIT.objectiveCheckContradiction, ['任务要求的检查仍未通过，因此不能报告任务已完成。', 'A check required by this task still failed, so completion was not confirmed.']],
  [AUDIT.scopedAssertionCountMismatch, ['脚本的断言数量与可核实的结果不符，不能确认所述通过数。', 'The claimed assertion count does not match a verified script result.']],
  [AUDIT.visualVerificationMissing, ['当前产物缺少与结论匹配的浏览器或画面验收证据。逻辑检查或截图本身不能证明浏览器功能通过。', 'The corresponding browser or visual verification is unconfirmed. A logic check or screenshot alone does not verify functional browser behavior.']],
])

// Never interpolate a rejected model draft, command line or raw error.
function auditExplanation(locale, missingRequirements) {
  if (!Array.isArray(missingRequirements)) return ''
  const index = normalizeTurnLocale(locale) === 'zh' ? 0 : 1
  const messages = missingRequirements.map(code => AUDIT_EXPLANATIONS.get(code)?.[index]).filter(Boolean)
  return [...new Set(messages)].slice(0, 3).join(' ')
}

export function formatIncompleteTerminalText(reason, {
  locale,
  fallbackText = '',
  hasVerificationTools = false,
  maxIterations = 0,
  preserveFallbackText = false,
  missingRequirements = [],
} = {}) {
  const normalizedReason = String(reason || '').trim().toLowerCase()
  if (normalizedReason === 'final_answer_evidence_contradiction') {
    const explanation = auditExplanation(locale, missingRequirements)
    if (explanation) return explanation
    // Even an old checkpoint may contain the rejected draft, never replay it.
    return COPY[normalizeTurnLocale(locale)].final_answer_evidence_contradiction
  }
  const normalizedFallback = preserveFallbackText
    ? localizedTerminalModelText(locale, fallbackText, { strictLocale: true })
    : ''
  if (normalizedFallback) return normalizedFallback
  const localizedCopy = COPY[normalizeTurnLocale(locale)]
  const localized = localizedCopy[normalizedReason] || localizedCopy.turn_incomplete
  if (typeof localized === 'string') return localized
  if (typeof localized === 'function') {
    return localized({ maxIterations: Math.max(1, Number(maxIterations) || 1) })
  }
  if (localized && typeof localized === 'object') {
    return localized[hasVerificationTools ? 'available' : 'unavailable']
  }
  return localizedCopy.turn_incomplete
}

export function partialResultCopy(locale) {
  return normalizeTurnLocale(locale) === 'zh'
    ? Object.freeze({
        heading: '任务中断',
        resultLabel: '已经完成的部分',
        fileLabel: '文件',
        pathLabel: '路径',
        countLabel: '数量',
        defaultToolName: '工具',
        credentialPlaceholder: '[已隐藏凭据]',
        completedSuffix: '已成功完成。',
        labelSeparator: '：',
        itemSeparator: '；',
        listSeparator: '、',
        interruptedText: '后续模型请求未能继续，任务尚未完成。请重试以继续。',
        incompleteText: '任务尚未完成。请重试以继续。',
      })
    : Object.freeze({
        heading: 'Task interrupted',
        resultLabel: 'Completed work',
        fileLabel: 'Files',
        pathLabel: 'Path',
        countLabel: 'Counts',
        defaultToolName: 'tool',
        credentialPlaceholder: '[credential redacted]',
        completedSuffix: 'completed successfully.',
        labelSeparator: ': ',
        itemSeparator: '; ',
        listSeparator: ', ',
        interruptedText: 'A later model request could not continue, so the task is incomplete. Retry to continue.',
        incompleteText: 'The task is incomplete. Retry to continue.',
      })
}

export function priorOutcomeStatusCopy(locale, { blocker = '', verifiedFiles = [] } = {}) {
  const normalizedLocale = normalizeTurnLocale(locale)
  const localizedBlocker = localizedReason(locale, blocker, {
    zh: '上一轮执行未完成',
    en: 'the prior execution did not complete',
  })
  const files = [...new Set((Array.isArray(verifiedFiles) ? verifiedFiles : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean))]
  return normalizedLocale === 'zh'
    ? [
        `上一轮仍未完成：${localizedBlocker}。`,
        files.length > 0
          ? `已确认存在的文件：${files.join('、')}；文件存在不代表整项任务已经完成。`
          : '',
        '在取得新的执行与验证证据前，不能标记为完成。',
      ].filter(Boolean).join('\n')
    : [
        `The prior turn is still incomplete: ${localizedBlocker}.`,
        files.length > 0
          ? `Verified files: ${files.join(', ')}; a file's existence does not mean the entire task is complete.`
          : '',
        'The task cannot be marked complete until new execution and verification evidence is available.',
      ].filter(Boolean).join('\n')
}

export function terminalProtectionCopy(locale) {
  return normalizeTurnLocale(locale) === 'zh'
    ? Object.freeze({
        incompleteTaskText: '任务尚未完成。请重试以继续；若仍失败，请检查模型和工具调用支持。',
        unverifiedFileText: '任务尚未通过最终验收。已提交到本地的文件仍会保留并显示其验证状态；未通过验证的受管理产物不会作为最终交付。请重试以继续。',
        filteredClarificationText: '需要你补充信息后才能继续。已隐藏模型异常收尾时返回的代码内容。',
        filteredCompletedFileText: '文件已通过工具生成并完成交付。已隐藏模型返回的代码内容。',
        filteredCompletedTaskText: '任务已通过工具执行并完成必要验证。已隐藏模型返回的代码内容。',
        clarificationText: '需要你补充信息后才能继续。',
      })
    : Object.freeze({
        incompleteTaskText: 'The task is incomplete. Retry to continue; if it still fails, check model and tool-call support.',
        unverifiedFileText: 'The task has not passed final acceptance. Files written locally are preserved with their verification status, but unverified managed artifacts are not delivered as final output. Retry to continue.',
        filteredClarificationText: 'More information is required before the task can continue. Code returned during an invalid model wrap-up was hidden.',
        filteredCompletedFileText: 'The file was generated and delivered through tools. Code returned by the model was hidden.',
        filteredCompletedTaskText: 'The task was executed through tools and the required verification completed. Code returned by the model was hidden.',
        clarificationText: 'More information is required before the task can continue.',
      })
}

export function budgetExceededCopy(locale, reason) {
  const normalizedReason = localizedReason(locale, reason, {
    zh: '模型调用预算已用尽',
    en: 'the model-call budget was exhausted',
  })
  if (normalizeTurnLocale(locale) === 'zh') {
    return {
      completedModelResponse: '已执行模型返回的最后一批工具调用，但模型 token 预算已用尽。已保存检查点；重试后可从当前进度继续，不会重复已完成的工具调用。',
      wrapUpPrompt: `任务预算已用尽(${normalizedReason})。请基于目前已经取得的进展给出总结：做完了什么、还差什么、建议用户下一步怎么做。不要再调用任何工具。`,
      fallbackText: `(任务预算已用尽：${normalizedReason}。可以点「重试」从断点继续。)`,
    }
  }
  return {
    completedModelResponse: 'The final batch of tool calls returned by the model was executed, but the model token budget is exhausted. A checkpoint was saved; retry to continue from the current progress without repeating completed tool calls.',
    wrapUpPrompt: `The task budget is exhausted (${normalizedReason}). Summarize the progress so far: what was completed, what remains, and what the user should do next. Do not call any tools.`,
    fallbackText: `(Task budget exhausted: ${normalizedReason}. Select “Retry” to continue from the checkpoint.)`,
  }
}

export function reasoningStopDetail(error, diagnostic, locale) {
  const budget = error.reasoningBudget
  if (!diagnostic || !budget || !Number.isSafeInteger(budget.maxTokens)) return ''
  const model = String(budget.model).replace(/[\r\n]/g, ' ').slice(0, 160)
  const limit = Number.isSafeInteger(error.reasoningLimitChars) ? ' limit_chars=' + error.reasoningLimitChars : ''
  const data = 'model=' + model + ' effort=' + (budget.effort || 'none') + ' max_tokens=' + budget.maxTokens
    + ' type=' + diagnostic + limit
  const lower = /^[a-z_-]{1,24}$/i.test(budget.lower || '') ? '/effort ' + budget.lower : null
  const action = locale === 'en'
    ? (lower ? 'Use ' + lower + ' and continue the unfinished step.' : 'Choose a model with lower effort and continue the unfinished step.')
    : (lower ? '请执行 ' + lower + '，再继续未完成的步骤。' : '请切换到支持较低思考强度的模型，再继续未完成的步骤。')
  return data + '\n' + action
}
