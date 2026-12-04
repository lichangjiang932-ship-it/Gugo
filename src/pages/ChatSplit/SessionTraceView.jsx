import { useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, Download, Search } from 'lucide-react'
import { redactSensitiveText } from '../../../shared/sensitiveText.js'
import { copyTextToClipboard } from '../../lib/clipboard.js'

function compactLine(value, max = 140) {
  const text = redactSensitiveText(String(value || '')).replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function formatJsonBlock(value) {
  if (value == null || value === '') return ''
  if (typeof value !== 'string') {
    try { return redactSensitiveText(JSON.stringify(value, null, 2)) } catch { return redactSensitiveText(String(value)) }
  }
  try { return redactSensitiveText(JSON.stringify(JSON.parse(value), null, 2)) } catch { return redactSensitiveText(value) }
}

function summarizeToolResult(call) {
  const raw = call?.status === 'error' ? (call.result || call.error) : call?.result
  if (!raw) return call?.status === 'running' ? 'running…' : ''
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.stdout === 'string' && parsed.stdout.trim()) return compactLine(parsed.stdout, 120)
        if (typeof parsed.error === 'string' && parsed.error.trim()) return compactLine(parsed.error, 120)
        if (typeof parsed.path === 'string') return compactLine(parsed.path, 120)
        if (typeof parsed.filename === 'string') return compactLine(parsed.filename, 120)
      }
    } catch { /* raw text */ }
  }
  return compactLine(raw, 120)
}

function formatDuration(startedAt, completedAt) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt < startedAt) return ''
  const ms = completedAt - startedAt
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
  const sec = ms / 1000
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`
}

function buildTraceRows(messages, t) {
  const rows = []
  let turnNumber = 0
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg) continue
    if (msg.role === 'user') {
      turnNumber += 1
      const content = String(msg.content || '').trim()
      rows.push({
        id: `user:${msg.id || rows.length}`,
        kind: 'user',
        turnNumber,
        badge: t('chatMessages.traceBadgeUser'),
        preview: compactLine(content, 160),
        fullText: redactSensitiveText(content),
        searchText: content.toLowerCase(),
      })
      continue
    }
    if (msg.role !== 'assistant') continue
    const toolCalls = Array.isArray(msg.meta?.toolCalls) ? msg.meta.toolCalls : []
    const reasoningTrace = Array.isArray(msg.meta?.reasoningTrace)
      ? msg.meta.reasoningTrace.filter((entry) => typeof entry?.text === 'string' && entry.text.trim())
      : []
    const fallbackReasoning = reasoningTrace.length === 0 && typeof msg.meta?.reasoning === 'string' && msg.meta.reasoning.trim()
      ? [{ iteration: 0, text: msg.meta.reasoning, toolCountBefore: 0 }]
      : []
    const thoughts = reasoningTrace.length > 0 ? reasoningTrace : fallbackReasoning

    let thoughtCursor = 0
    const pushThoughtsBefore = (toolCount) => {
      while (thoughtCursor < thoughts.length && (thoughts[thoughtCursor].toolCountBefore ?? 0) <= toolCount) {
        const entry = thoughts[thoughtCursor]
        const text = String(entry.text || '').trim()
        rows.push({
          id: `thought:${msg.id || turnNumber}:${thoughtCursor}`,
          kind: 'thinking',
          turnNumber,
          badge: t('chatMessages.traceBadgeThinking'),
          preview: compactLine(text, 160),
          fullText: redactSensitiveText(text),
          searchText: text.toLowerCase(),
        })
        thoughtCursor += 1
      }
    }

    toolCalls.forEach((call, callIndex) => {
      pushThoughtsBefore(callIndex)
      const argsPreview = compactLine(call?.arguments || '', 110)
      const resultPreview = summarizeToolResult(call)
      const duration = formatDuration(call?.startedAt, call?.completedAt)
      rows.push({
        id: `tool:${msg.id || turnNumber}:${call?.id || callIndex}`,
        kind: 'tool',
        turnNumber,
        status: call?.status || 'success',
        badge: t('chatMessages.traceBadgeTool'),
        toolName: String(call?.name || 'tool'),
        argsPreview,
        resultPreview,
        argsFull: formatJsonBlock(call?.arguments),
        resultFull: formatJsonBlock(call?.status === 'error' ? (call.result || call.error) : call?.result || call?.liveOutput),
        duration,
        searchText: `${call?.name || ''} ${call?.arguments || ''} ${call?.result || ''} ${call?.error || ''}`.toLowerCase(),
      })
    })

    pushThoughtsBefore(Number.MAX_SAFE_INTEGER)

    const replyText = String(msg.content || '').trim()
    rows.push({
      id: `assistant:${msg.id || rows.length}`,
      kind: 'assistant',
      turnNumber,
      badge: t('chatMessages.traceBadgeAssistant'),
      preview: replyText ? compactLine(replyText, 160) : (toolCalls.length > 0 ? t('chatMessages.traceToolCallsOnly') : ''),
      fullText: redactSensitiveText(replyText),
      muted: !replyText,
      searchText: replyText.toLowerCase(),
    })
  }
  return { rows, turnCount: turnNumber }
}

function CopyMiniButton({ value, t }) {
  const [copied, setCopied] = useState(false)
  const copy = (event) => {
    event.stopPropagation()
    void copyTextToClipboard(value).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    }).catch(() => {})
  }
  return (
    <button type="button" className="chat-trace-copy-btn" onClick={copy} aria-label={t('chatMessages.copy')}>
      {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
      <span>{copied ? t('chatMessages.copied') : t('chatMessages.copy')}</span>
    </button>
  )
}

function formatTraceAsMarkdown(rows, sessionTitle = '') {
  const heading = `# ${String(sessionTitle || 'Session Trace').trim()}`
  const sections = [heading]
  for (const row of rows) {
    if (row.kind === 'user') {
      sections.push(`\n## Turn ${row.turnNumber} · ${row.badge}\n\n${row.fullText}`)
    } else if (row.kind === 'thinking') {
      sections.push(`\n### ${row.badge}\n\n> ${row.fullText.replace(/\n/g, '\n> ')}`)
    } else if (row.kind === 'tool') {
      const dur = row.duration ? ` (${row.duration})` : ''
      sections.push(
        `\n### ${row.badge}: \`${row.toolName}\`${dur}\n\n\`\`\`json\n${row.argsFull}\n\`\`\`\n\n\`\`\`\n${row.resultFull || ''}\n\`\`\``,
      )
    } else if (row.kind === 'assistant' && row.fullText) {
      sections.push(`\n### ${row.badge}\n\n${row.fullText}`)
    }
  }
  return `${sections.join('\n')}\n`
}

export default function SessionTraceView({ messages = [], sessionTitle = '', t }) {
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [expandedIds, setExpandedIds] = useState(() => new Set())
  const [exported, setExported] = useState(false)
  const rowRefs = useRef(new Map())

  const { rows, turnCount } = useMemo(() => buildTraceRows(messages, t), [messages, t])
  const toolCount = useMemo(() => rows.filter((row) => row.kind === 'tool').length, [rows])
  const thoughtCount = useMemo(() => rows.filter((row) => row.kind === 'thinking').length, [rows])

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((row) => {
      if (filter === 'thinking' && row.kind !== 'thinking') return false
      if (filter === 'tools' && row.kind !== 'tool') return false
      if (filter === 'replies' && row.kind !== 'assistant' && row.kind !== 'user') return false
      if (q && !row.searchText.includes(q)) return false
      return true
    })
  }, [filter, query, rows])

  const toggleRow = (id) => {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const focusRow = (id) => {
    setFilter('all')
    setQuery('')
    setExpandedIds((current) => new Set(current).add(id))
    window.requestAnimationFrame(() => {
      rowRefs.current.get(id)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    })
  }

  return (
    <div className="chat-trace-view flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="session-trace-view">
      <div className="chat-trace-toolbar">
        <div className="chat-trace-toolbar-left">
          <div className="chat-trace-filters" role="tablist" aria-label={t('chatMessages.tabTrace')}>
            {[
              ['all', t('chatMessages.traceFilterAll')],
              ['thinking', t('chatMessages.traceFilterThinking')],
              ['tools', t('chatMessages.traceFilterTools')],
              ['replies', t('chatMessages.traceFilterReplies')],
            ].map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`chat-trace-filter-btn ${filter === key ? 'is-active' : ''}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="chat-trace-stats">
            <span>{t('chatMessages.traceStatsTurns', { count: turnCount })}</span>
            <span>·</span>
            <span>{t('chatMessages.traceStatsCalls', { count: toolCount })}</span>
            {thoughtCount > 0 && (
              <>
                <span>·</span>
                <span>{t('chatMessages.traceStatsThoughts', { count: thoughtCount })}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <label className="chat-trace-search">
            <Search className="h-3.5 w-3.5 shrink-0 text-ink-fade" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('chatMessages.traceSearchPlaceholder')}
              className="chat-trace-search-input"
            />
          </label>
          {rows.length > 0 && (
            <button
              type="button"
              data-testid="trace-export-markdown"
              className={`chat-trace-export-btn ${exported ? 'is-done' : ''}`}
              onClick={() => {
                const md = formatTraceAsMarkdown(rows, sessionTitle)
                const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
                const url = URL.createObjectURL(blob)
                const a = document.createElement('a')
                const safeName = String(sessionTitle || 'trace').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'trace'
                a.href = url
                a.download = `${safeName}-trace.md`
                a.click()
                URL.revokeObjectURL(url)
                setExported(true)
                window.setTimeout(() => setExported(false), 1800)
              }}
            >
              {exported ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Download className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>{t(exported ? 'chatMessages.traceExported' : 'chatMessages.traceExportMarkdown')}</span>
            </button>
          )}
        </div>
      </div>

      {rows.length > 0 && (
        <div className="chat-trace-strip" aria-hidden="false">
          <div className="chat-trace-strip-track">
            {rows.map((row) => (
              <button
                key={`bar:${row.id}`}
                type="button"
                className="chat-trace-bar"
                data-kind={row.kind}
                data-status={row.status || undefined}
                title={row.kind === 'tool' ? `${row.toolName}: ${row.argsPreview}` : `${row.badge}: ${row.preview}`}
                onClick={() => focusRow(row.id)}
              />
            ))}
          </div>
        </div>
      )}

      <div className="chat-trace-scroll flex-1 overflow-y-auto px-4 py-3 sm:px-6">
        {filteredRows.length === 0 ? (
          <div className="chat-trace-empty">{t('chatMessages.traceEmpty')}</div>
        ) : (
          <div className="chat-trace-list">
            {filteredRows.map((row) => {
              const expanded = expandedIds.has(row.id)
              const hasDetail = row.kind === 'tool'
                ? Boolean(row.argsFull || row.resultFull)
                : Boolean(row.fullText)
              return (
                <div
                  key={row.id}
                  ref={(node) => {
                    if (node) rowRefs.current.set(row.id, node)
                    else rowRefs.current.delete(row.id)
                  }}
                  className="chat-trace-item"
                  data-kind={row.kind}
                  data-status={row.status || undefined}
                  data-expanded={expanded ? 'true' : 'false'}
                >
                  <button
                    type="button"
                    className="chat-trace-row"
                    onClick={() => hasDetail && toggleRow(row.id)}
                    aria-expanded={hasDetail ? expanded : undefined}
                  >
                    <span className="chat-trace-dot" data-kind={row.kind} data-status={row.status || undefined} aria-hidden="true" />
                    <span className="chat-trace-badge" data-kind={row.kind} data-status={row.status || undefined}>{row.badge}</span>
                    {row.kind === 'tool' ? (
                      <span className="chat-trace-content">
                        <code className="chat-trace-tool-name">{row.toolName}</code>
                        {row.argsPreview && <span className="chat-trace-args">{row.argsPreview}</span>}
                        {row.resultPreview && (
                          <>
                            <span className="chat-trace-arrow" aria-hidden="true">→</span>
                            <span className="chat-trace-result">{row.resultPreview}</span>
                          </>
                        )}
                      </span>
                    ) : (
                      <span className={`chat-trace-content ${row.muted ? 'is-muted' : ''}`}>
                        {row.preview}
                      </span>
                    )}
                    {row.duration && <span className="chat-trace-duration">{row.duration}</span>}
                    {hasDetail && (
                      <ChevronDown className={`chat-trace-chevron ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
                    )}
                  </button>
                  {expanded && hasDetail && (
                    <div className="chat-trace-detail">
                      {row.kind === 'tool' ? (
                        <>
                          {row.argsFull && (
                            <div className="chat-trace-detail-block">
                              <div className="chat-trace-detail-head">
                                <span>{t('chatMessages.toolArguments')}</span>
                                <CopyMiniButton value={row.argsFull} t={t} />
                              </div>
                              <pre>{row.argsFull}</pre>
                            </div>
                          )}
                          {row.resultFull && (
                            <div className="chat-trace-detail-block">
                              <div className="chat-trace-detail-head">
                                <span>{row.status === 'error' ? t('chatMessages.toolError') : t('chatMessages.toolResult')}</span>
                                <CopyMiniButton value={row.resultFull} t={t} />
                              </div>
                              <pre>{row.resultFull}</pre>
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="chat-trace-detail-block">
                          <div className="chat-trace-detail-head">
                            <span>{row.badge}</span>
                            <CopyMiniButton value={row.fullText} t={t} />
                          </div>
                          <pre className="chat-trace-prose">{row.fullText}</pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
