import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { Check, Copy, GitFork, RotateCcw, Undo2 } from 'lucide-react'
import { normalizeModelUsage, normalizeOptionalUsageNumber } from '../../../../../shared/modelUsage.js'
import { copyTextToClipboard } from '../../../../lib/clipboard.js'
import { rewindTurnSnapshotsApi } from '../../../../lib/fileSnapshotClient.js'
import { formatMessageDateTime, formatMessageTime } from '../../../../lib/messageTime.js'
import { copyableMessageText } from '../messageContent.js'

// Only the fork controls depend on whether the conversation is running.
// Do not re-parse every historical answer just to hide or reveal its action.
const ForkAvailability = createContext(true)
export function MessageForkScope({ enabled, children }) {
  return <ForkAvailability.Provider value={enabled}>{children}</ForkAvailability.Provider>
}

function ForkAction({ children }) {
  return useContext(ForkAvailability) ? children : null
}

const MUTATING_FILE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'patch_file',
  'multi_edit',
  'batch_rename',
  'image_transform',
  'pdf_transform',
  'archive_extract',
  'file_download',
])

function hasTurnFileMutations(msg) {
  const toolCalls = Array.isArray(msg?.meta?.toolCalls) ? msg.meta.toolCalls : []
  if (toolCalls.some((call) => MUTATING_FILE_TOOLS.has(call?.name) && call?.status !== 'error')) {
    return true
  }
  return (Array.isArray(msg?.meta?.verifiedLocalFiles) && msg.meta.verifiedLocalFiles.length > 0)
    || (Array.isArray(msg?.meta?.retainedLocalFiles) && msg.meta.retainedLocalFiles.length > 0)
}

function finiteOptionalNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

function formatCompactTokenCount(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

function formatTurnElapsed(seconds, t) {
  if (seconds < 1) return t('chatMessages.durationLessThanSecond')
  if (seconds < 60) {
    return t('chatMessages.durationSeconds', { seconds: Math.floor(seconds * 10) / 10 })
  }
  return t('chatMessages.durationMinutesSeconds', {
    minutes: Math.floor(seconds / 60), seconds: Math.floor(seconds) % 60,
  })
}

function turnMeasurements(meta, t, showsExecutionElapsed) {
  if (!meta || meta.streaming || meta.paused || meta.interrupted || meta.serverRecoveryBlocked) return null
  const usage = normalizeModelUsage(meta.turnModelUsage)
  const total = usage?.totalTokens ?? (usage?.completionTokens !== undefined
    ? usage.promptTokens + usage.completionTokens : null)
  const { turnStartedAt: start, turnCompletedAt: end } = meta
  const hasElapsed = Number.isFinite(start) && start > 0 && Number.isFinite(end) && end >= start
  const metrics = []
  if (Number.isFinite(total)) {
    metrics.push(t('chatMessages.turnTokensCompact', { value: formatCompactTokenCount(total) }))
  }
  if (hasElapsed && !showsExecutionElapsed) {
    metrics.push(t('chatMessages.turnWallTime', { value: formatTurnElapsed((end - start) / 1000, t) }))
  }
  return { label: metrics.join(' · '), hasElapsed }
}

export function UserMeta({ forking = false, lang, msg, onForkMessage, t }) {
  return (
    <div className="mt-1 flex min-h-6 items-center justify-end gap-2 text-xs leading-5 text-ink-fade tabular-nums">
      <span data-testid="user-message-time" className="chat-message-meta pointer-events-none opacity-0 transition-opacity group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100" title={formatMessageDateTime(msg.timestamp, lang)}>{formatMessageTime(msg.timestamp, lang)}</span>
      {!msg.meta?.streaming && (
        <div className="chat-message-actions pointer-events-none flex items-center gap-0.5 opacity-0 transition-opacity group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100">
          {typeof onForkMessage === 'function' && (
            <ForkAction>
              <button
                type="button"
                onClick={() => onForkMessage(msg)}
                className="chat-message-action inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-ink-fade transition-colors hover:bg-ink/[0.055] hover:text-ink disabled:cursor-wait disabled:opacity-60"
                title={t('chatMessages.forkFromMessageTitle')}
                data-testid="fork-user-message"
                disabled={forking}
              >
                <GitFork className="h-3 w-3" aria-hidden="true" />
                {t(forking ? 'chatMessages.forkingMessage' : 'chatMessages.forkMessage')}
              </button>
            </ForkAction>
          )}
          <CopyButton content={msg.content} t={t} />
        </div>
      )}
    </div>
  )
}

export function AssistantMeta({ forking = false, isCurrentStreamingMessage, lang, msg, onForkMessage, onRetryModelFailure, sessionId = '', showArtifactPreview, showsExecutionElapsed = false, t }) {
  const latency = finiteOptionalNumber(msg.meta?.latency)
  // A turn can span many requests. Only pair cache hits with their own input count.
  const requestUsage = normalizeModelUsage(msg.meta?.modelUsage)
  const promptTokens = normalizeOptionalUsageNumber(msg.meta?.modelContextUsage?.inputTokens)
    ?? requestUsage?.promptTokens
  const cacheHitTokens = requestUsage?.cacheHitTokens
  const cacheHitPercent = promptTokens > 0 && promptTokens === requestUsage?.promptTokens
    && cacheHitTokens !== undefined && cacheHitTokens <= promptTokens
    ? Math.round((cacheHitTokens / promptTokens) * 100)
    : null
  const turnId = String(msg.meta?.serverTurnId || '').trim()
  const showTurnRewind = Boolean(!isCurrentStreamingMessage && sessionId && turnId && hasTurnFileMutations(msg))
  const measurements = !isCurrentStreamingMessage && turnMeasurements(msg.meta, t, showsExecutionElapsed)
  return (
    <div className={`${showArtifactPreview ? 'mt-2 px-2' : 'mt-1'} flex flex-wrap items-center gap-2 text-xs text-ink-fade/85 tabular-nums`}>
      {measurements?.label && <span data-testid="assistant-turn-usage" className="text-ink-fade">{measurements.label}</span>}
      <div data-testid="assistant-message-meta" className="chat-message-meta pointer-events-none flex items-center gap-2 opacity-0 transition-opacity group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100">
        <span title={formatMessageDateTime(msg.timestamp, lang)}>{formatMessageTime(msg.timestamp, lang)}</span>
        {msg.meta?.type === 'model_reply' && <span>{t('chatMessages.model', { name: msg.meta.modelName })}</span>}
        {msg.meta?.type === 'model_reply' && latency !== null && !measurements?.hasElapsed && !showsExecutionElapsed && <span>{t('chatMessages.latency', { value: latency })}</span>}
        {promptTokens > 0 && (
          <span data-testid="assistant-message-tokens">{t('chatMessages.inputTokensCompact', { value: formatCompactTokenCount(promptTokens) })}</span>
        )}
        {cacheHitPercent !== null && (
          <span data-testid="assistant-message-cache-hit">{t('chatMessages.cacheHitCompact', { percent: cacheHitPercent })}</span>
        )}
      </div>
      <div className="flex-1" />
      {!isCurrentStreamingMessage && (
        <div data-testid="assistant-message-actions" className="chat-message-actions ml-auto flex items-center gap-0.5 opacity-0 pointer-events-none transition-opacity group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100">
          {showTurnRewind && (
            <>
              <RewindTurnButton sessionId={sessionId} turnId={turnId} t={t} />
              <span className="mx-1 h-3 w-px bg-ink/10" aria-hidden="true" />
            </>
          )}
          {typeof onForkMessage === 'function' && (
            <ForkAction>
              <button
                type="button"
                onClick={() => onForkMessage(msg)}
                className="chat-message-action inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-ink-fade transition-colors hover:bg-ink/[0.055] hover:text-ink disabled:cursor-wait disabled:opacity-60"
                title={t('chatMessages.forkFromMessageTitle')}
                data-testid="fork-assistant-message"
                disabled={forking}
              >
                <GitFork className="h-3 w-3" aria-hidden="true" />
                {t(forking ? 'chatMessages.forkingMessage' : 'chatMessages.forkMessage')}
              </button>
            </ForkAction>
          )}
          {typeof onRetryModelFailure === 'function' && (
            <button
              type="button"
              onClick={() => onRetryModelFailure(msg)}
              className="chat-message-action inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-ink-fade transition-colors hover:bg-ink/[0.055] hover:text-ink"
              title={t('chatMessages.resendMessage')}
              data-testid="retry-model-request"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />{t('chatMessages.resend')}
            </button>
          )}
          <CopyButton content={msg.content} t={t} />
        </div>
      )}
    </div>
  )
}

function CopyButton({ content, t }) {
  const [copyState, setCopyState] = useState('idle')
  const resetTimerRef = useRef(null)

  useEffect(() => () => window.clearTimeout(resetTimerRef.current), [])

  const copy = async () => {
    try {
      await copyTextToClipboard(copyableMessageText(content))
      setCopyState('copied')
    } catch {
      setCopyState('error')
    }
    window.clearTimeout(resetTimerRef.current)
    resetTimerRef.current = window.setTimeout(() => setCopyState('idle'), 1600)
  }

  const label = copyState === 'copied'
    ? t('chatMessages.copied')
    : copyState === 'error'
      ? t('chatMessages.copyFailed')
      : t('chatMessages.copy')

  return (
    <button
      type="button"
      onClick={copy}
      data-testid="copy-message"
      className={`inline-flex h-6 items-center gap-1 rounded-control px-1.5 transition-colors hover:bg-ink/[0.055] hover:text-ink ${copyState === 'error' ? 'text-danger' : 'text-ink-fade'}`}
      title={copyState === 'idle' ? t('chatMessages.copyContent') : label}
      aria-live="polite"
    >
      {copyState === 'copied' ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}{label}
    </button>
  )
}

function RewindTurnButton({ sessionId, turnId, t }) {
  const [status, setStatus] = useState('idle')
  const [detail, setDetail] = useState('')

  const executeRewind = async () => {
    setStatus('rewinding')
    setDetail('')
    try {
      const result = await rewindTurnSnapshotsApi({ sessionId, turnId })
      const count = Number(result?.count) || 0
      if (count > 0) {
        setStatus('done')
        setDetail(t('chatMessages.rewindSuccess', { count }))
      } else {
        setStatus('none')
        setDetail(t('chatMessages.rewindNone'))
      }
    } catch (error) {
      setStatus('error')
      setDetail(error?.message || t('chatMessages.rewindFailed'))
    }
  }

  if (status === 'confirm') {
    return (
      <span className="inline-flex items-center gap-1.5" data-testid="rewind-turn-confirm">
        <button
          type="button"
          onClick={executeRewind}
          data-testid="rewind-turn-confirm-yes"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-danger hover:bg-danger/10"
        >
          <Undo2 className="h-3 w-3" aria-hidden="true" />
          {t('chatMessages.rewindConfirm')}
        </button>
        <button
          type="button"
          onClick={() => setStatus('idle')}
          data-testid="rewind-turn-confirm-cancel"
          className="text-ink-fade hover:text-ink"
        >
          {t('chatMessages.rewindCancel')}
        </button>
      </span>
    )
  }

  if (status === 'done' || status === 'none' || status === 'error') {
    return (
      <span
        data-testid="rewind-turn-status"
        className={`inline-flex items-center gap-1 ${status === 'error' ? 'text-danger' : status === 'done' ? 'text-success' : 'text-ink-fade'}`}
        aria-live="polite"
      >
        {status === 'done' && <Check className="h-3 w-3" aria-hidden="true" />}
        {detail}
      </span>
    )
  }

  return (
    <button
      type="button"
      onClick={() => setStatus('confirm')}
      disabled={status === 'rewinding'}
      data-testid="rewind-turn-files"
      className="chat-message-action inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-ink-fade transition-colors hover:bg-ink/[0.055] hover:text-ink disabled:cursor-wait disabled:opacity-60"
      title={t('chatMessages.rewindTurnFiles')}
    >
      <Undo2 className="h-3 w-3" aria-hidden="true" />
      {status === 'rewinding' ? t('chatMessages.rewindingFiles') : t('chatMessages.rewindTurnFiles')}
    </button>
  )
}
