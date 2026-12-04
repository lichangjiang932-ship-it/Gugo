import { memo, useEffect, useId, useRef, useState } from 'react'
import { BrainCircuit, Check, ChevronDown, Copy } from 'lucide-react'
import { copyTextToClipboard } from '../../../lib/clipboard.js'

function firstMeaningfulLine(text = '') {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines[0] || ''
}

function ThinkingBlock({ text = '', streaming = false, defaultExpanded = false, t }) {
  const raw = String(text || '').trim()
  const [userExpanded, setUserExpanded] = useState(null)
  const [copied, setCopied] = useState(false)
  const expanded = userExpanded !== null ? userExpanded : (streaming || defaultExpanded)
  const bodyRef = useRef(null)
  const copyTimerRef = useRef(null)
  const bodyId = useId()

  useEffect(() => {
    if (streaming && expanded && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight
    }
  }, [streaming, expanded, raw])

  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
  }, [])

  if (!raw) return null
  const preview = firstMeaningfulLine(raw)

  const handleCopy = (event) => {
    event.stopPropagation()
    void copyTextToClipboard(raw).then(() => {
      setCopied(true)
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500)
    }).catch(() => {})
  }

  return (
    <div
      className="chat-thinking-block"
      data-testid="thinking-block"
      data-streaming={streaming ? 'true' : undefined}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <button
        type="button"
        className="chat-thinking-block-head"
        data-testid="thinking-toggle"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setUserExpanded(!expanded)}
      >
        <BrainCircuit className="chat-thinking-block-icon" aria-hidden="true" />
        <span className="chat-thinking-block-label">{t('agentReport.thought')}</span>
        {preview && (
          <>
            <span className="chat-thinking-block-sep" aria-hidden="true">·</span>
            <span className="chat-thinking-block-preview" title={preview}>{preview}</span>
          </>
        )}
        <ChevronDown
          className={`chat-thinking-block-chevron ${expanded ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>
      {expanded && (
        <div className="chat-thinking-block-body-wrap">
          {!streaming && (
            <button
              type="button"
              onClick={handleCopy}
              className={`chat-thinking-block-copy ${copied ? 'is-copied' : ''}`}
              aria-label={copied ? t('chatMessages.copied') : t('chatMessages.copy')}
              title={copied ? t('chatMessages.copied') : t('chatMessages.copy')}
            >
              {copied ? <Check className="h-3 w-3" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
            </button>
          )}
          <div
            id={bodyId}
            ref={bodyRef}
            className="chat-thinking-block-body"
            data-testid="thinking-body"
          >
            {raw}
          </div>
        </div>
      )}
    </div>
  )
}

export default memo(ThinkingBlock)
