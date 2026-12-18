import { TOOL_CALL_STATUS } from '../../../store/taskStatus.js'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { ReasoningTrace } from './ActivityTraces.jsx'
import { TOOL_PHASE_LABEL_KEYS } from './messageRow/taskProgressPresentation.js'
import { toolCallLabel } from '../../../lib/toolCallPresentation.js'

/**
 * 降级链路可视化:provider 重试 / 切换以一条 amber 文字行透出,
 * 让用户知道「模型没死,只是换了条路」,而不是只看到转圈。
 */
function retryReasonLabel(reason, t) {
  const code = String(reason || '').trim().toLowerCase()
  if (!code) return ''
  if (code === 'reasoning_runaway') return t('chatMessages.modelRetryReasonReasoning')
  if (code === 'stream_timeout') return t('chatMessages.modelRetryReasonTimeout')
  if (code === 'output_truncated') return t('chatMessages.modelRetryReasonTruncated')
  if (code === 'empty_response') return t('chatMessages.modelRetryReasonEmpty')
  if (code === 'stream_interrupted') return t('chatMessages.modelRetryReasonInterrupted')
  const httpMatch = code.match(/^http_(\d{3})$/)
  if (httpMatch) return `HTTP ${httpMatch[1]}`
  return ''
}

function fallbackNotice(meta, t) {
  const fb = meta?.modelFallback
  if (!fb) return null
  const retry = fb.kind === 'retry'
  if (retry && !meta.streaming) return null
  const reasonText = retry ? retryReasonLabel(fb.reason, t) : ''
  return (
    <div className="chat-activity-line chat-activity-line-fallback" data-testid="model-fallback">
      <span className="chat-activity-mark chat-activity-mark-fallback" aria-hidden="true">{retry ? '\u21bb' : '\u21c4'}</span>
      <span className="chat-activity-label">{retry ? t('chatMessages.modelRetrying') : t('chatMessages.modelFailover')}</span>
      {retry && fb.attempt ? <span className="chat-activity-arg">({fb.attempt})</span> : null}
      {reasonText ? <span className="chat-activity-arg">· {reasonText}</span> : null}
      {!retry && fb.to ? <span className="chat-activity-arg">{'\u2192'} {fb.to}</span> : null}
      {fb.modelName ? <span className="chat-activity-arg">({fb.modelName})</span> : null}
    </div>
  )
}

/**
 * 实时状态行 —— 每个阶段都有明确的文字状态,杜绝「批次完成后不知道在干什么」的黑箱:
 *   - modelActivity(model)       → Waiting for the model…
 *   - modelActivity(responding)  → Drafting response…
 *   - modelActivity(reviewing)   → Reviewing execution results…
 *   - 有工具在跑                  → 由 ToolCallTrace 时间线展示,这里不重复
 * 数据全部来自 turn 事件流(turnEventDispatch 写进 msg.meta)。
 */
export default function ActivityStream({ msg }) {
  const { t } = useT()
  const meta = msg?.meta || {}
  const toolCalls = Array.isArray(meta.toolCalls) ? meta.toolCalls : []
  const running = [...toolCalls].reverse().find((call) => call.status === TOOL_CALL_STATUS.RUNNING) || null
  const fallback = fallbackNotice(meta, t)
  const connectionNeedsAttention = ['reconnecting', 'cancelling'].includes(meta.serverConnectionState)
  const hasReasoningSummary = Boolean(String(meta.reasoning || '').trim())
  // Whether any of the reply has actually reached the reader. Text the model
  // writes before its first tool call is held server-side, so the stream can be
  // long underway while this is still false.
  const hasAnswerText = meta.modelTiming?.version === 1
    ? Number.isFinite(meta.modelTiming.firstPublicAt) : Boolean(String(msg?.content || '').trim())

  if (running && !connectionNeedsAttention) {
    return fallback
      ? <div className="chat-activity-stream mb-2" role="status" aria-live="polite">{fallback}</div>
      : null
  }

  return (
    <>
      {fallback && <div className="chat-activity-stream mb-2" role="status" aria-live="polite">{fallback}</div>}
      <ReasoningTrace
        text={meta.reasoning || ''}
        streaming={!!meta.streaming}
        completed={!meta.streaming && hasReasoningSummary}
        label={meta.streaming ? activityLabel(meta, toolCalls, t, hasAnswerText) : t('chatMessages.reasoningCompleted')}
        detail={meta.streaming && !connectionNeedsAttention ? activityDetail(meta.modelActivity, t) : ''}
        startedAt={meta.modelActivity?.startedAt}
        testId="model-activity"
      />
    </>
  )
}

function activityLabel(meta, toolCalls, t, hasAnswerText = false) {
  if (meta?.serverConnectionState === 'reconnecting') return t('chatMessages.reconnectingTask')
  if (meta?.serverConnectionState === 'cancelling') return t('chatMessages.cancellingTask')
  const activity = meta?.modelActivity
  // draft_text is an internal scratchpad, not a user-facing work step. Keep
  // ordinary progress and timing but leave its raw name in the tool trace.
  const scratchpadActivity = activity?.toolName === 'draft_text'
  if (activity?.kind === 'tool_call_ready') {
    return scratchpadActivity ? t('chatMessages.continuingTask')
      : t('chatMessages.toolCallReady', { name: toolCallLabel(activity.toolName, t) })
  }
  if (activity?.kind === 'tool_arguments' || activity?.phase === 'tool_arguments') {
    return scratchpadActivity ? t('chatMessages.continuingTask')
      : t('toolActivity.preparingArguments', { name: toolCallLabel(activity.toolName, t) })
  }
  if (activity?.kind === 'reasoning') return t('chatMessages.activityReasoning')
  if (activity?.kind === 'responding' && meta.modelTiming?.version === 1
    && Number.isFinite(meta.modelTiming.firstProgressAt) && !Number.isFinite(meta.modelTiming.firstPublicAt)) {
    return t('usage.waitingPublicOutput')
  }
  if (activity?.kind === 'model' && activity.phase === 'compacting') return t('chatMessages.activityCompacting')
  if (activity?.kind === 'model' && activity.phase === 'compaction_fallback') return t('chatMessages.activityCompactionFallback')
  if (activity?.kind === 'model' && activity.phase === 'started') return t('chatMessages.activityModelConnecting')
  if (activity?.kind === 'model' && activity.phase === 'waiting_first_token') return t('chatMessages.reasoningActive')
  // A pause in the middle of a tool's arguments: name the call the model is in
  // the middle of writing (a whole slide deck, say) without claiming it is
  // producing anything right now — the detail line says how long it has paused.
  if (activity?.kind === 'model' && activity.phase === 'idle' && activity.toolName && !scratchpadActivity) {
    return t('toolActivity.argumentsPaused', { name: toolCallLabel(activity.toolName, t) })
  }
  if (activity?.kind === 'model' && activity.phase === 'idle') return t('chatMessages.activityModelPaused')
  if (activity?.kind === 'model' && activity.phase === 'retrying') return t('chatMessages.activityModelRetrying')
  if (activity?.kind === 'model') return t('chatMessages.activityModelWorking')
  // Only claim output is arriving once some has. Before that the model is
  // writing text the reader has not been given yet, and the drafting label is
  // the honest one.
  if (activity?.kind === 'responding') {
    return hasAnswerText ? t('chatMessages.activityReceivingOutput') : t('chatMessages.activityReasoning')
  }
  if (activity?.kind === 'reviewing') return t('chatMessages.reviewingResults')
  // Progress events describe the last completed batch. A newer model/tool
  // activity is the current work and must win, otherwise the UI can remain on
  // a stale "batch_completed" label while the next model call is running.
  const progress = meta?.progress
  // TaskProgressTable already displays the last tool batch in detail.
  if (Object.hasOwn(TOOL_PHASE_LABEL_KEYS, progress?.phase)) return t('chatMessages.continuingTask')
  if (progress?.phase) return t('chatMessages.activityWorkingPhase', { phase: progress.phase })
  if (Number.isFinite(progress?.completed) && Number.isFinite(progress?.total) && progress.total > 0) {
    return t('chatMessages.activityProcessing', { completed: progress.completed, total: progress.total })
  }
  if (toolCalls.length > 0) return t('chatMessages.continuingTask')
  return t('chatMessages.preparingTask')
}

function activityDetail(activity, t) {
  if (!activity) return ''
  const parts = []
  if (activity.phase === 'idle' && Number.isFinite(activity.idleMs) && activity.idleMs >= 1000) {
    parts.push(t('toolActivity.lastOutputAgo', { seconds: Math.floor(activity.idleMs / 1000) }))
  }
  return parts.join(' · ')
}
