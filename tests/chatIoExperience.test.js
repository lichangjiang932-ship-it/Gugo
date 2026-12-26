import { missingArtifactBlocker } from '../server/services/loop/runtime-initializeCompletion.js'
import { ARTIFACT_DELIVERY_INCOMPLETE_REASON } from '../server/services/turnTerminalProjection.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { readSourceTree } from './sourceTree.js'
import { toolFailureFacts, toolFailureSummary } from '../src/lib/toolFailurePresentation.js'
import { toolCallLabel } from '../src/lib/toolCallPresentation.js'
import { assistantTimelinePresentation, stableTimelineSegments } from '../src/pages/ChatSplit/chatMessages/messageRow/timelinePresentation.js'

const composerSource = readSourceTree('../src/pages/ChatSplit/chatComposer/') + fs.readFileSync(new URL('../src/pages/ChatSplit/ChatComposer.jsx', import.meta.url), 'utf8')
const messagesSource = readSourceTree('../src/pages/ChatSplit/chatMessages/') + fs.readFileSync(new URL('../src/pages/ChatSplit/ChatMessages.jsx', import.meta.url), 'utf8')
const chatSource = readSourceTree('../src/pages/ChatSplit/')
const chatSendActionsSource = fs.readFileSync(new URL('../src/pages/ChatSplit/chatSendActions.js', import.meta.url), 'utf8')
const chatTurnRecoverySource = fs.readFileSync(new URL('../src/pages/ChatSplit/useChatTurnRecovery.js', import.meta.url), 'utf8')
const composerActionsSource = fs.readFileSync(new URL('../src/pages/ChatSplit/chatComposer/ComposerActions.jsx', import.meta.url), 'utf8')
const lifecycleSource = fs.readFileSync(new URL('../src/pages/ChatSplit/useChatSessionLifecycle.js', import.meta.url), 'utf8')
const messageListSource = fs.readFileSync(new URL('../src/pages/ChatSplit/ChatMessages.jsx', import.meta.url), 'utf8')
const messageRowSource = fs.readFileSync(new URL('../src/pages/ChatSplit/chatMessages/MessageRow.jsx', import.meta.url), 'utf8')
  + readSourceTree('../src/pages/ChatSplit/chatMessages/messageRow/')
const serverTurnSource = fs.readFileSync(new URL('../src/pages/ChatSplit/serverTurnFlow.js', import.meta.url), 'utf8')
const activityTracesSource = fs.readFileSync(new URL('../src/pages/ChatSplit/chatMessages/ActivityTraces.jsx', import.meta.url), 'utf8')
const activityStreamSource = fs.readFileSync(new URL('../src/pages/ChatSplit/chatMessages/ActivityStream.jsx', import.meta.url), 'utf8')
const chatViewSource = fs.readFileSync(new URL('../src/pages/ChatSplit/ChatSplitView.jsx', import.meta.url), 'utf8')
const markdownSource = fs.readFileSync(new URL('../src/components/MarkdownRenderer.jsx', import.meta.url), 'utf8')
  + readSourceTree('../src/components/markdown/')
const toolCardSource = fs.readFileSync(new URL('../src/components/ToolCallCard.jsx', import.meta.url), 'utf8')
const stylesSource = fs.readFileSync(new URL('../src/index.css', import.meta.url), 'utf8')
const runtimeCompletionSource = fs.readFileSync(new URL('../server/services/loop/runtime-initializeCompletion.js', import.meta.url), 'utf8')
const incompleteTerminalPresentationSource = fs.readFileSync(new URL('../server/services/loop/incompleteTerminalPresentation.js', import.meta.url), 'utf8')

test('chat composer accepts pasted files and shows managed upload state', () => {
  assert.match(composerSource, /onPaste=/)
  assert.match(composerSource, /getClipboardFiles/)
  assert.match(composerSource, /item\.uploadStatus === 'uploading'/)
  assert.match(composerSource, /item\.uploadStatus === 'error'/)
})

test('chat drafts persist while failure resend and copy actions stay real', () => {
  assert.match(lifecycleSource, /SET_SESSION_DRAFT[\s\S]{0,180}text: input/)
  assert.match(lifecycleSource, /attachments: normalizeDraftAttachments\(attachmentsRef\.current\)/)
  assert.match(lifecycleSource, /const nextDraft = readSessionDraft\(\(state\.sessionDrafts \|\| \{\}\)\[nextId\]\)/)
  assert.match(lifecycleSource, /if \(!preserveAttachments\) setAttachments\(nextDraft\.attachments\)/)
  assert.match(
    chatSendActionsSource,
    /await triggerSendFlow\([\s\S]{0,120}typedContent \|\| describeAttachmentPrompt\(currentAttachments, lang\),[\s\S]{0,80}currentAttachments,[\s\S]{0,120}\(\{ sessionId: acceptedSessionId \}/,
  )
  assert.doesNotMatch(chatSource, /handleRegenerateMessage|canRegenerateAssistantMessage|onRegenerateMessage/)
  assert.doesNotMatch(chatSource, /handleDeleteMessage/)
  // Message editing was removed by request: there is no edit action on a sent
  // message, no editing banner over the composer, and no replay-truncate path
  // that only existed to rewind history for an edited resend. Asserting the
  // absence is what keeps it from quietly coming back.
  assert.doesNotMatch(messagesSource + composerSource, /onEditMessage|editingMessageId|message-edit-banner|edit-user-message/)
  assert.doesNotMatch(chatSendActionsSource + chatSource, /replayDraft|handleEditMessage|handleCancelMessageEdit/)
  assert.doesNotMatch(chatSendActionsSource, /TRUNCATE_MESSAGES/)
  assert.match(messageRowSource, /<CopyButton content=\{msg\.content\}/)
  assert.match(messageRowSource, /copyTextToClipboard\(copyableMessageText\(content\)\)/)
  assert.match(messageRowSource, /chatMessages\.copied/)
  assert.doesNotMatch(messagesSource, /onDeleteMessage|<Trash2/)
  assert.match(messageRowSource, /isModelPreExecutionFailure\(msg\) \? onRetryModelFailure : null/)
  assert.match(messageRowSource, /data-testid="retry-model-request"/)
  assert.doesNotMatch(messageRowSource, /data-testid="edit-assistant-prompt"/)
  assert.doesNotMatch(messageRowSource, /data-testid="regenerate-assistant-message"/)
  assert.doesNotMatch(messageRowSource, /onDeleteMessage/)
})

test('fresh sessions use a deterministic local title without a competing model request', () => {
  assert.match(chatSource, /UPDATE_SESSION_TITLE_FOR/)
  assert.doesNotMatch(chatSource, /summarizeSessionTitle/)
})

test('leaving chat detaches the view without cancelling the active server turn', () => {
  assert.doesNotMatch(lifecycleSource, /abortCtrlRef\.current\?\.abort\(\)/)
  assert.match(lifecycleSource, /getTurnRun\(state\.activeSessionId\)/)
  assert.match(lifecycleSource, /subscribeTurnRuns\(syncActiveTurn\)/)
  assert.match(chatTurnRecoverySource, /cancelTurnRun\(activeSessionId\)/)
  assert.match(chatTurnRecoverySource, /if \(!cancelTurnRun\(activeSessionId\)\) abortCtrlRef\.current\?\.abort\(\)/)
})

test('streaming no longer reparses stable markdown or delays messages by history index', () => {
  assert.doesNotMatch(messagesSource, /delay:\s*i\s*\*/)
  assert.match(markdownSource, /export default memo\(MarkdownRenderer\)/)
  assert.match(toolCardSource, /export default memo\(ToolCallCard\)/)
})

test('only the streaming assistant hides copy actions while completed messages remain copyable', () => {
  assert.match(messageListSource, /isGenerating = false/)
  assert.match(messageListSource, /const generatingMessageId = isGenerating/)
  assert.match(messageRowSource, /<AssistantMeta[\s\S]*?isCurrentStreamingMessage=\{isCurrentStreamingMessage\}/)
  assert.match(messageRowSource, /function AssistantMeta[\s\S]*?!isCurrentStreamingMessage &&/)
  assert.match(messageRowSource, /function UserMeta[\s\S]*?!msg\.meta\?\.streaming &&/)
  assert.doesNotMatch(messageRowSource, /function (?:UserMeta|AssistantMeta)\([^)]*isGenerating/)
  assert.match(messageRowSource, /chat-message-actions/)
  assert.match(messageRowSource, /<MarkdownRenderer[\s\S]*?streaming=\{isCurrentStreamingMessage\}/)
  assert.match(markdownSource, /function CodeBlock\(\{ children, streaming = false \}\)/)
  assert.match(markdownSource, /!streaming && \(/)
  assert.match(messageRowSource, /const isMessageComplete = !isCurrentStreamingMessage/)
  assert.match(messageRowSource, /const isSuspendedTurn = msg\.meta\?\.interrupted === true \|\| msg\.meta\?\.paused === true/)
  assert.match(messageRowSource, /const canPresentManagedDeliverables = isMessageComplete[\s\S]*?msg\.meta\?\.failed !== true[\s\S]*?!isSuspendedTurn/)
  assert.match(messageRowSource, /const canPresentLocalFiles = isMessageComplete[\s\S]*?\|\| isSuspendedTurn[\s\S]*?\|\| msg\.meta\?\.failed === true/)
  assert.match(messageRowSource, /const canPresentDeliverables = canPresentManagedDeliverables \|\| canPresentLocalFiles/)
  assert.match(messageRowSource, /const showArtifactPreview = !!artifactPreview && canPresentManagedDeliverables/)
  assert.match(chatViewSource, /isGenerating=\{isGenerating\}/)
})

test('local mutation receipts stay visible when managed-artifact acceptance fails', () => {
  assert.doesNotMatch(runtimeCompletionSource, /未通过验证的中间文件不会交付/)
  assert.doesNotMatch(runtimeCompletionSource, /文件工具连续纠错|所需文件尚未通过完整性验证/)
  assert.deepEqual(missingArtifactBlocker(['create_html_app']), {
    reason: ARTIFACT_DELIVERY_INCOMPLETE_REASON, missingRequirements: ['deliverable_html'],
  })
  assert.match(incompleteTerminalPresentationSource, /已提交到本地的文件仍会保留并显示其验证状态/)
  assert.match(incompleteTerminalPresentationSource, /未通过验证的受管理产物不会作为最终交付/)
  assert.match(incompleteTerminalPresentationSource, /Files written locally are preserved with their verification status/)
  assert.match(incompleteTerminalPresentationSource, /unverified managed artifacts are not delivered as final output/)
  assert.match(messageRowSource, /const canPresentLocalFiles = isMessageComplete[\s\S]*?\|\| isSuspendedTurn[\s\S]*?\|\| msg\.meta\?\.failed === true/)
})

test('composer sends steering drafts while preserving a pause-only interruption control', () => {
  assert.match(composerActionsSource, /<ModelPicker/)
  assert.match(composerActionsSource, /data-testid="context-ring"/)
  assert.match(composerSource, /hasDraftText=\{hasComments \|\| Boolean\(String\(input \|\| ''\)\.trim\(\)\)\}/)
  assert.match(composerSource, /hasAttachments=\{Array\.isArray\(attachments\) && attachments\.length > 0\}/)
  assert.match(composerActionsSource, /const hasDraftContent = hasDraftText \|\| hasAttachments/)
  assert.match(composerActionsSource, /const primaryActionPausesTurn = isGenerating && !hasDraftContent/)
  assert.match(composerActionsSource, /data-testid="composer-pause-action"[\s\S]*?onClick=\{requestPause\}/)
  assert.doesNotMatch(composerActionsSource, /data-testid="composer-stop-action"/)
  assert.match(composerActionsSource, /onClick=\{primaryActionPausesTurn \? requestPause : onSend\}/)
  assert.match(composerActionsSource, /const requestPause = typeof onPause === 'function' \? onPause : onAbort/)
  assert.match(composerActionsSource, /const primaryDisabled = primaryActionPausesTurn \? false : \(sendDisabled \|\| Boolean\(primaryBlockedReason\)\)/)
  assert.match(composerActionsSource, /\{primaryActionPausesTurn[\s\S]*?<Pause[\s\S]*?<ArrowUp/)
  assert.match(composerActionsSource, /chatComposer\.pause/)
  assert.doesNotMatch(composerActionsSource, /chatComposer\.steer/)
  assert.doesNotMatch(composerSource, />Enter<\/span>/)
})

test('transient tool readiness is visible in the streaming assistant without creating a tool trace', () => {
  assert.match(activityStreamSource, /activity\?\.kind === 'tool_call_ready'/)
  assert.match(activityStreamSource, /chatMessages\.toolCallReady/)
  const t = (key) => key
  assert.equal(toolCallLabel('', t), 'chatMessages.toolUnknown')
  assert.equal(toolCallLabel('bash_exec', t), 'chatMessages.toolBashExec')
  assert.equal(toolCallLabel('custom_tool', t), 'custom_tool')
  assert.match(activityStreamSource, /toolCallLabel\(activity\.toolName, t\)/)
  assert.match(activityStreamSource, /testId="model-activity"/)
})

test('tool failures expose status, retryability, attempts, and recovery hints', () => {
  const call = {
    status: 'error', errorCode: 'RATE_LIMIT', errorStatus: 429,
    retryable: true, attempts: 2, errorHint: 'Wait before retrying.',
  }
  const t = (key) => key === 'chatMessages.toolRetry' ? 'Retry' : key
  assert.deepEqual(toolFailureFacts(call, t), ['RATE_LIMIT', 'HTTP 429', '2x', 'Retry'])
  assert.equal(toolFailureSummary(call, t), 'Wait before retrying.')
  assert.deepEqual(toolFailureFacts({ ...call, errorStatus: null, retryable: false, attempts: 0 }, t), ['RATE_LIMIT'])
  // The JSX behavior tests exercise rendering; these checks only guard the
  // component's connection to the shared presentation helpers.
  assert.match(toolCardSource, /toolFailureFacts\(call, t\)/)
  assert.match(toolCardSource, /toolFailureSummary\(call, t\)/)
})

test('selected slash skill renders as a quiet inline tag inside the composer', () => {
  assert.match(composerSource, /function splitLeadingSkillCommand/)
  assert.match(composerSource, /data-testid="active-skill-command"/)
  assert.match(composerSource, /bg-ink\/5[\s\S]{0,120}text-ink-soft/)
  assert.match(composerSource, /value=\{skillCommand\.command \? skillCommand\.body : input\}/)
  assert.match(chatSource, /runtimeSkillIds=\{runtimeSkills\.filter\(\(skill\) => skill\.runnable !== false\)\.map\(\(skill\) => skill\.id\)\}/)
  assert.match(chatViewSource, /skillIds=\{runtimeSkillIds\}/)
})

test('sent slash skill keeps a quiet inline tag inside the soft user bubble', () => {
  assert.match(messagesSource, /function splitUserSkillCommand/)
  assert.match(messagesSource, /data-testid="sent-skill-command"/)
  assert.match(messagesSource, /chat-user-skill-message/)
  assert.match(stylesSource, /\.chat-user-skill-message\s*\{[\s\S]*?background:\s*rgb\(var\(--color-paper-2-rgb\)[\s\S]*?box-shadow:\s*none;/)
})

test('long-term memory remains internal instead of adding a disclosure after every answer', () => {
  assert.doesNotMatch(messagesSource, /MemoryUsageDisclosure|getMemoriesByIdsApi|chatMessages\.memoryUsed/)
})

test('mini timeline keeps a narrow inset from the chat surface edge', () => {
  assert.match(stylesSource, /\.chat-mini-timeline\s*\{\s*left:\s*0\.75rem;\s*\}/)
  assert.doesNotMatch(stylesSource, /\.chat-mini-timeline\s*\{[^}]*left:\s*0\.5rem/)
  assert.doesNotMatch(stylesSource, /\.chat-mini-timeline\s*\{[^}]*calc\(50%\s*-\s*28rem\)/)
})

test('message time, model, and latency reveal with copy actions on hover or focus', () => {
  const userTime = messageRowSource.match(/data-testid="user-message-time"[\s\S]*?<\/span>/)?.[0] || ''
  const assistantMeta = messageRowSource.match(/data-testid="assistant-message-meta"[\s\S]*?<\/div>/)?.[0] || ''

  for (const revealable of [userTime, assistantMeta]) {
    assert.match(revealable, /chat-message-meta/)
    assert.match(revealable, /opacity-0/)
    assert.match(revealable, /pointer-events-none/)
    assert.match(revealable, /group-hover\/message:opacity-100/)
    assert.match(revealable, /group-focus-within\/message:opacity-100/)
  }

  assert.match(userTime, /formatMessageTime\(msg\.timestamp, lang\)/)
  assert.match(assistantMeta, /formatMessageTime\(msg\.timestamp, lang\)/)
  assert.match(assistantMeta, /chatMessages\.model/)
  assert.match(assistantMeta, /chatMessages\.latency/)
  assert.doesNotMatch(assistantMeta, /creditsCharged|creditsBalance|billingError/)
  assert.match(stylesSource, /@media \(hover: none\), \(pointer: coarse\)[\s\S]*?\.chat-message-actions,\s*\.chat-message-meta\s*\{[\s\S]*?opacity:\s*1;[\s\S]*?pointer-events:\s*auto;/)
})

test('user messages stay right-aligned in a soft bubble while metadata remains outside the text flow', () => {
  const bubble = messageRowSource.match(/data-testid="user-message-bubble"[\s\S]*?<\/div>/)?.[0] || ''
  assert.match(bubble, /chat-user-message/)
  assert.doesNotMatch(bubble, /user-message-time|chat-message-actions/)
  assert.match(messageRowSource, /flex max-w-\[min\(620px,72%\)\] flex-col items-end/)
  assert.match(messageRowSource, /mt-1 flex min-h-6[\s\S]{0,180}leading-5[\s\S]{0,80}tabular-nums/)
  assert.match(stylesSource, /\.chat-user-message\s*\{[\s\S]*?border-radius:\s*1\.125rem;[\s\S]*?background:\s*rgb\(var\(--color-paper-2-rgb\)[\s\S]*?padding:\s*0\.62rem 0\.9rem;[\s\S]*?box-shadow:\s*none;/)
})

test('tool activity is an inline label while command arguments and logs default collapsed', () => {
  // The row resolves its label through the traced-with-verb helper, and that
  // helper still falls back to the human tool label for richer tool names.
  assert.match(toolCardSource, /stepRowLabel\(call\.name, kind, t\)/)
  assert.match(toolCardSource, /toolCallLabel\(name, t\)/)
  assert.match(toolCardSource, /chat-tool-label[^>]*>\{label\}/)
  assert.match(toolCardSource, /chat-tool-raw-name[^>]*>\{call\.name \|\| label\}/)
  assert.match(toolCardSource, /const isExpanded = expanded === true/)
  assert.doesNotMatch(activityTracesSource, /shouldAutoExpandToolCall|defaultExpandedCallKey/)
  assert.match(stylesSource, /\.chat-tool-action\s*\{[\s\S]*?display:\s*inline-flex;/)
})

test('composer stays compact, softly framed, and keeps a circular primary action', () => {
  assert.match(composerSource, /data-testid="chat-composer-surface"/)
  assert.match(composerSource, /chat-composer-surface[\s\S]{0,120}min-h-\[108px\][\s\S]{0,120}rounded-\[22px\] border/)
  assert.doesNotMatch(composerSource, /focus-within:-translate-y-px|focus-within:border-blue/)
  assert.match(stylesSource, /\.chat-composer-surface\s*\{[\s\S]*?box-shadow:[\s\S]*?0 4px 16px/)
  assert.match(stylesSource, /\.chat-composer-surface:focus-within\s*\{[\s\S]*?box-shadow:[\s\S]*?0 6px 20px/)
  assert.match(stylesSource, /\.chat-composer-project-strip\s*\{[\s\S]*?width:\s*fit-content;[\s\S]*?margin-bottom:\s*0\.5rem/)
  assert.match(composerActionsSource, /h-8 w-8[\s\S]{0,80}rounded-full/)
})

test('reasoning stays a compact live status while tool traces remain inspectable', () => {
  const reasoningTrace = activityTracesSource.match(/function ReasoningTrace[\s\S]*?(?=\nexport function ToolCallTrace)/)?.[0] || ''
  const toolCallTrace = activityTracesSource.match(/function ToolCallTrace[\s\S]*$/)?.[0] || ''

  assert.match(reasoningTrace, /if \(!streaming && !completed\) return null/)
  assert.match(reasoningTrace, /reasoningCompleted/)
  assert.match(reasoningTrace, /role=\{streaming \? 'status' : undefined\}/)
  assert.doesNotMatch(reasoningTrace, /<pre/)
  assert.match(toolCallTrace, /const normalizedCalls = Array\.isArray\(calls\) \? calls : \[\]/)
  assert.match(toolCallTrace, /useState\(false\)/)
  assert.match(toolCallTrace, /chat-tool-list/)
  assert.match(toolCallTrace, /chat-timeline-history/)
  assert.match(toolCallTrace, /aria-expanded=\{showAll\}/)
  assert.doesNotMatch(toolCallTrace, /chatMessages\.clickExpand/)
  assert.doesNotMatch(toolCallTrace, /chatMessages\.execution/)
})

test('one assistant turn preserves narration and tool batches in their recorded order', () => {
  const opening = '**Inspect**\n\nRead both files.\n\n'
  const middle = '**Verify**\n\nCheck the edited result.\n\n'
  const answer = '**Result**\n\nVerification passed.'
  const content = opening + middle + answer
  const calls = [
    { id: 'first-read', name: 'read_file', textOffset: opening.length, status: 'success' },
    { id: 'second-read', name: 'read_file', textOffset: opening.length, status: 'success' },
    { id: 'verify', name: 'run_command', textOffset: opening.length + middle.length, status: 'running' },
  ]
  const before = structuredClone(calls)
  const timeline = stableTimelineSegments(content, calls)
  assert.deepEqual(timeline.map((segment) => segment.kind), ['text', 'tools', 'text', 'tools', 'text'])
  assert.deepEqual(timeline.filter((segment) => segment.kind === 'text').map((segment) => segment.text), [opening, middle, answer])
  const batches = timeline.filter((segment) => segment.kind === 'tools')
  assert.deepEqual(batches.map((segment) => segment.calls.map((call) => call.id)), [['first-read', 'second-read'], ['verify']])
  assert.deepEqual(batches.map((segment) => segment.stepOffset), [0, 2])
  const presented = assistantTimelinePresentation(timeline)
  assert.equal(presented.hasPublicNarration, true)
  assert.equal(presented.answer, answer)
  assert.deepEqual(presented.execution.map((segment) => segment.kind), ['text', 'tools', 'text', 'tools'])
  assert.equal(presented.execution.some((segment) => segment.text === answer), false, 'final text is rendered exactly once')
  const completed = stableTimelineSegments(content, calls.map((call) => ({ ...call, status: 'success' })))
  assert.deepEqual(completed.map((segment) => segment.key), timeline.map((segment) => segment.key), 'completion does not reorder or remount earlier tool batches')
  assert.deepEqual(calls, before)
  assert.deepEqual(assistantTimelinePresentation(stableTimelineSegments(answer, [])), {
    answer, execution: [], hasPublicNarration: false,
  }, 'a plain final reply is not an execution or private-reasoning transcript')
})

test('reasoning does not expose raw text or character counts', () => {
  const reasoningTrace = activityTracesSource.match(/function ReasoningTrace[\s\S]*?(?=\nexport function ToolCallTrace)/)?.[0] || ''
  assert.doesNotMatch(reasoningTrace, /text\.length/)
  assert.doesNotMatch(reasoningTrace, /chatMessages\.characters/)
  assert.doesNotMatch(reasoningTrace, /\{text\}/)
})

test('completed artifact rows do not revert to streaming source when a later message generates', () => {
  assert.match(messageRowSource, /const isCurrentStreamingMessage = msg\.meta\?\.streaming === true/)
  assert.match(messageRowSource, /msg\.meta\?\.streaming == null && msg\.id === generatingMessageId/)
  assert.match(messageRowSource, /const isMessageComplete = !isCurrentStreamingMessage/)
  assert.match(messageRowSource, /function CollapsedArtifactContent/)
  assert.match(messageRowSource, /artifact-completion-summary/)
  assert.doesNotMatch(messageRowSource, /Server turn completed/)
  assert.match(messageRowSource, /<ArtifactReferenceLinks[\s\S]*?msg=\{msg\}/)
})

test('model setup failures use one durable in-message card without a duplicate toast', () => {
  assert.doesNotMatch(serverTurnSource, /toast\.error/)
  assert.match(messageRowSource, /const modelSetupFailure = msg\.meta\?\.failed === true && isModelSetupFailure\(msg\)/)
  assert.match(messageRowSource, /modelSetupFailure \? \([\s\S]{0,100}<ModelSetupFailureCard/)
  assert.match(messageRowSource, /testId="model-setup-error-card"/)
  assert.match(messageRowSource, /onClick=\{onManageModels\}/)
})

test('git, browser and goal tools read as words in the trace, in both languages', async () => {
  const { translateKey } = await import('../src/i18n/translations.js')
  // These used to print the raw tool name (`git_log`, `git_blame`) next to
  // translated rows such as 读取, because the label table did not know them.
  const names = ['git_log', 'git_blame', 'git_commit', 'git_push', 'git_write', 'git_rollback', 'search_tools',
    'browser_open_url', 'browser_click', 'browser_type', 'browser_screenshot', 'browser_snapshot',
    'browser_console', 'browser_state', 'browser_wait', 'goal_plan_status', 'goal_plan_rewrite', 'goal_step_update']
  for (const lang of ['zh', 'en']) {
    const t = (key) => translateKey(key, lang)
    for (const name of names) {
      const label = toolCallLabel(name, t)
      assert.notEqual(label, name, `${lang}: ${name} has a label`)
      assert.doesNotMatch(label, /^(?:chatMessages|toolActivity)\./, `${lang}: ${name} label resolves`)
    }
  }
  assert.equal(toolCallLabel('git_log', (key) => translateKey(key, 'zh')), 'Git 历史')
  assert.equal(toolCallLabel('git_blame', (key) => translateKey(key, 'en')), 'Git blame')
})

test('a rejected-arguments failure tells the reader what happened, not the model what to do', async () => {
  const { translateKey } = await import('../src/i18n/translations.js')
  const t = (key) => translateKey(key, 'zh')
  const call = {
    status: 'error',
    result: { ok: false, code: 'tool_arguments_validation_failed', error: '工具参数校验失败：path 必须是字符串', hint: '请按工具参数定义修正后重新调用。' },
  }
  const summary = toolFailureSummary(call, t)
  assert.doesNotMatch(summary, /请按工具参数定义修正后重新调用/)
  assert.match(summary, /没有执行/)
  // Other failures keep their own reason.
  assert.match(toolFailureSummary({ status: 'error', result: { ok: false, error: 'ENOENT: no such file' } }, t), /ENOENT/)
})
