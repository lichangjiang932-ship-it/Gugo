import { isValidElement, useEffect, useRef, useState } from 'react'
import { CodeReader } from './OutputReader.jsx'
import { Check, ChevronDown, Copy, Maximize2, WrapText } from 'lucide-react'
import { useT } from '../../i18n/I18nProvider.jsx'
import { copyTextToClipboard } from '../../lib/clipboard.js'
import { nodeText, selectedTextIntersects } from './markdownUtils.js'

export function SelectableFileLink({
  anchorProps,
  children,
  href,
  localPath,
  onLinkClick,
}) {
  const { t } = useT()
  const [copyState, setCopyState] = useState('idle')
  const timerRef = useRef(null)
  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
  }, [])
  const copyPath = async (event) => {
    event.preventDefault()
    event.stopPropagation()
    try {
      await copyTextToClipboard(localPath)
      setCopyState('copied')
    } catch {
      setCopyState('error')
    }
    if (timerRef.current) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setCopyState('idle'), 1600)
  }

  return (
    <span className="chat-inline-file-reference">
      <a
        {...anchorProps}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="inline-artifact-link"
        title={anchorProps?.title || nodeText(children)}
        className="chat-output-file-name font-semibold decoration-current/45 underline-offset-4 hover:decoration-current"
        onClick={(event) => {
          if (selectedTextIntersects(event.currentTarget)) {
            event.preventDefault()
            return
          }
          if (onLinkClick?.(href, event)) event.preventDefault()
        }}
      >
        {children}
      </a>
      {localPath && (
        <button
          type="button"
          data-testid="copy-local-path"
          className="chat-inline-path-copy"
          aria-label={copyState === 'copied' ? t('chatMessages.copied') : t('chatMessages.copyContent')}
          title={copyState === 'copied' ? t('chatMessages.copied') : localPath}
          onClick={copyPath}
        >
          {copyState === 'copied'
            ? <Check className="h-3 w-3 text-success" />
            : <Copy className="h-3 w-3" />}
        </button>
      )}
    </span>
  )
}

/** Lines a finished block shows before it folds behind "show all". */
const CODE_FOLD_LINES = 24

export function CodeBlock({ children, streaming = false }) {
  const { t } = useT()
  const [copyState, setCopyState] = useState('idle')
  const [expanded, setExpanded] = useState(false)
  const [wrapped, setWrapped] = useState(false)
  const [focused, setFocused] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const viewport = useRef(null)
  const timerRef = useRef(null)
  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
  }, [])
  const child = Array.isArray(children) ? children[0] : children
  const className = isValidElement(child) ? child.props.className || '' : ''
  const language = className.match(/language-([\w-]+)/)?.[1] || 'text'
  const source = nodeText(child).replace(/\n$/, '')
  const lines = source ? source.split('\n') : []
  const lineCount = lines.length
  const hasLongLine = lines.some((line) => line.length > 80)
  useEffect(() => {
    const el = viewport.current
    if (!el || streaming || wrapped || hasLongLine || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => setOverflowing(el.scrollWidth > el.clientWidth + 1))
    observer.observe(el)
    return () => observer.disconnect()
  }, [streaming, wrapped, hasLongLine, source])
  // A 300-line stylesheet pushed the actual answer a screen away. Finished
  // blocks fold; a streaming one never does, so nothing is hidden mid-write.
  const foldable = !streaming && lineCount > CODE_FOLD_LINES + 4
  const folded = foldable && !expanded

  const copy = async () => {
    try {
      await copyTextToClipboard(source)
      setCopyState('copied')
    } catch {
      setCopyState('error')
    }
    if (timerRef.current) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setCopyState('idle'), 1600)
  }

  const copyLabel = copyState === 'copied'
    ? t('chatMessages.copied')
    : copyState === 'error'
      ? t('chatMessages.copyFailed')
      : t('chatMessages.copy')

  return (
    <div className="chat-code-block not-prose my-3 overflow-hidden rounded-card border border-ink/10 bg-paper-2/70 shadow-sm">
      <div className="chat-code-block-header flex h-8 items-center justify-between border-b border-ink/10 bg-paper/45 px-3">
        <span className="font-mono text-xs uppercase tracking-[0.16em] text-ink-fade">
          {language}
          {lineCount >= 3 && <span className="ml-2 normal-case tracking-normal">{t('codeBlock.lines', { count: lineCount })}</span>}
        </span>
        {!streaming && (
          <div className="inline-flex items-center gap-1">
            {(lineCount >= 3 || hasLongLine) && <button type="button" className="code-focus-action"
              data-testid="code-focus" aria-haspopup="dialog" title={t('codeBlock.focus')} aria-label={t('codeBlock.focus')} onClick={() => setFocused(true)}>
              <Maximize2 size={14} aria-hidden="true" />
            </button>}
            {(hasLongLine || overflowing || wrapped) && (
              <button
                type="button"
                onClick={() => setWrapped((value) => !value)}
                aria-pressed={wrapped}
                title={wrapped ? t('codeBlock.unwrap') : t('codeBlock.wrap')}
                className={`inline-flex items-center gap-1 rounded-control px-1.5 py-0.5 text-xs transition-colors hover:bg-paper hover:text-ink ${wrapped ? 'bg-paper text-ink' : 'text-ink-fade'}`}
              >
                <WrapText className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">{wrapped ? t('codeBlock.unwrap') : t('codeBlock.wrap')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={copy}
              className={`chat-code-copy inline-flex items-center gap-1 rounded-control px-1.5 py-0.5 text-xs transition-colors hover:bg-paper hover:text-ink ${copyState === 'error' ? 'text-danger' : 'text-ink-fade'}`}
              aria-label={copyState === 'idle' ? t('chatMessages.copyContent') : copyLabel}
              aria-live="polite"
            >
              {copyState === 'copied' ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
              {copyLabel}
            </button>
          </div>
        )}
      </div>
      {focused && !streaming && <CodeReader language={language} count={lineCount} copy={copy} copyLabel={copyLabel}
        onClose={() => setFocused(false)}>{children}</CodeReader>}
      <div className={folded ? 'chat-code-folded relative' : 'relative'} data-folded={folded || undefined}>
        <pre ref={viewport}
          className={`chat-code-scroll m-0 p-3 text-meta leading-5 ${wrapped ? 'whitespace-pre-wrap break-words overflow-x-hidden' : 'overflow-x-auto'}`}
          data-wrapped={wrapped || undefined}
          style={folded ? { maxHeight: `calc(${CODE_FOLD_LINES} * 1.55rem + 1.7rem)`, overflowY: 'hidden' } : undefined}
        >
          {children}
        </pre>
        {foldable && (
          <button
            type="button"
            data-testid="code-block-fold"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="chat-code-fold-toggle flex w-full items-center justify-center gap-1 border-t border-ink/10 py-1.5 text-xs text-ink-fade transition-colors hover:bg-ink/[0.04] hover:text-ink"
          >
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
            {expanded ? t('codeBlock.collapse') : t('codeBlock.expand', { count: lineCount })}
          </button>
        )}
      </div>
    </div>
  )
}
