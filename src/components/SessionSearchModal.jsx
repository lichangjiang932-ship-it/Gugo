import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '../lib/router.jsx'
import { Bot, MessageSquare, Pin, Search, User, X } from 'lucide-react'
import { useAppContext } from '../store/AppContext.jsx'
import { isCompositionEvent } from '../lib/compositionEvent.js'
import { formatMessageTime } from '../lib/messageTime.js'
import { useT } from '../i18n/I18nProvider.jsx'
import Modal from './Modal.jsx'
import useSessionSearchResults from './leftRail/useSessionSearchResults.js'
import { searchLocalSessionsAsync } from '../lib/localSessionSearchIndex.js'

function HighlightedSnippet({ value }) {
  const parts = String(value || '').split(/(<mark>|<\/mark>)/g)
  const segments = parts.reduce((acc, part) => {
    if (part === '<mark>') return { ...acc, marked: true }
    if (part === '</mark>') return { ...acc, marked: false }
    if (!part) return acc
    return { ...acc, items: [...acc.items, { text: part, marked: acc.marked }] }
  }, { marked: false, items: [] }).items
  return (
    <>
      {segments.map((segment, index) => {
        return segment.marked
          ? <mark key={index} className="bg-accent-soft text-accent-ink rounded px-0.5">{segment.text}</mark>
          : <span key={index}>{segment.text}</span>
      })}
    </>
  )
}

function sessionActivityTime(session) {
  const updated = Number(session?.updatedAt) || 0
  const created = Number(session?.createdAt) || 0
  return Math.max(updated, created)
}

export default function SessionSearchModal() {
  const { state, dispatch } = useAppContext()
  const navigate = useNavigate()
  const { t, lang } = useT()
  const inputRef = useRef(null)
  const listRef = useRef(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const getLocalResults = useCallback(
    (value, options) => searchLocalSessionsAsync(state.sessions, value, options).then((res) => res.results),
    [state.sessions],
  )
  const { results, loading, error } = useSessionSearchResults({ open, query, getLocalResults, t })

  useEffect(() => {
    const openSearch = (event) => {
      const nextQuery = event?.detail?.query
      if (typeof nextQuery === 'string') setQuery(nextQuery)
      setSelectedIndex(0)
      setOpen(true)
    }
    const onKey = (event) => {
      if (isCompositionEvent(event) || event.defaultPrevented) return
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSelectedIndex(0)
        setOpen(true)
      }
      if (event.key === 'Escape' && open) {
        setOpen(false)
      }
    }
    window.addEventListener('session-search:open', openSearch)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('session-search:open', openSearch)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [open])

  const hasQuery = Boolean(query.trim())
  const recentSessions = useMemo(() => {
    if (!open || hasQuery) return []
    const items = Array.isArray(state.sessions) ? state.sessions : []
    return items
      .filter((session) => session?.id && !session.archivedAt)
      .slice()
      .sort((left, right) => {
        const leftPinned = Number(left.pinnedAt) || 0
        const rightPinned = Number(right.pinnedAt) || 0
        if (leftPinned !== rightPinned) return rightPinned - leftPinned
        return sessionActivityTime(right) - sessionActivityTime(left)
      })
      .slice(0, 6)
  }, [hasQuery, open, state.sessions])

  const shownResults = hasQuery ? results : []
  const navigableItems = hasQuery
    ? shownResults
    : recentSessions.map((session) => ({ sessionId: session.id, messageId: '' }))
  const clampedIndex = navigableItems.length > 0 ? Math.min(selectedIndex, navigableItems.length - 1) : -1

  useEffect(() => {
    if (!open || clampedIndex < 0) return
    const active = listRef.current?.querySelector(`[data-search-index="${clampedIndex}"]`)
    active?.scrollIntoView?.({ block: 'nearest' })
  }, [open, clampedIndex])

  if (!open) return null

  const openResult = (result) => {
    dispatch({ type: 'SWITCH_SESSION', payload: result.sessionId })
    const hash = result.messageId ? `#message-${encodeURIComponent(result.messageId)}` : ''
    navigate(`/chat${hash}`)
    setOpen(false)
    setQuery('')
    setSelectedIndex(0)
  }

  const handleInputKeyDown = (event) => {
    if (isCompositionEvent(event) || navigableItems.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setSelectedIndex((current) => (current + 1) % navigableItems.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setSelectedIndex((current) => (current - 1 + navigableItems.length) % navigableItems.length)
    } else if (event.key === 'Home') {
      event.preventDefault()
      setSelectedIndex(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      setSelectedIndex(navigableItems.length - 1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const chosen = navigableItems[clampedIndex >= 0 ? clampedIndex : 0]
      if (chosen) openResult(chosen)
    }
  }

  return (
    <Modal
      onClose={() => setOpen(false)}
      initialFocusRef={inputRef}
      ariaLabel={t('sessionSearch.placeholder')}
      overlayClassName="items-start px-4 pt-[12vh]"
      className="max-w-2xl border-ink/10 overflow-hidden"
    >
        <div className="session-search-field h-12 px-4 border-b border-ink-fade/30 flex items-center gap-3">
          <Search className="w-4 h-4 text-ink-fade" strokeWidth={1.7} />
          <input
            ref={inputRef}
            type="search"
            aria-label={t('sessionSearch.placeholder')}
            aria-activedescendant={clampedIndex >= 0 ? `session-search-option-${clampedIndex}` : undefined}
            autoComplete="off"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setSelectedIndex(0) }}
            onKeyDown={handleInputKeyDown}
            placeholder={t('sessionSearch.placeholder')}
            className="session-search-input flex-1 h-full bg-transparent outline-none text-sm text-ink placeholder:text-ink-fade"
          />
          <span className="font-mono text-xs text-ink-fade border border-ink-fade/40 rounded px-1.5 py-0.5" aria-hidden="true">Esc</span>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="flex h-9 w-9 items-center justify-center rounded-control hover:bg-paper-2 text-ink-fade hover:text-ink"
            title={t('common.cancel')}
            aria-label={t('common.cancel')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div ref={listRef} className="max-h-[56vh] overflow-y-auto p-2" role="listbox">
          {loading && (
            <div className="px-3 py-6 text-center text-xs text-ink-fade">{t('common.loading')}</div>
          )}
          {!loading && hasQuery && shownResults.length === 0 && (
            <div className="px-3 py-8 text-center text-xs text-ink-fade">{t('sessionSearch.empty')}</div>
          )}
          {!loading && !hasQuery && recentSessions.length === 0 && (
            <div className="px-3 py-8 text-center text-xs text-ink-fade">{t('sessionSearch.hint')}</div>
          )}
          {!loading && !hasQuery && recentSessions.length > 0 && (
            <div data-testid="session-search-recent">
              <div className="flex items-center justify-between gap-2 px-3 pb-1.5 pt-1 text-xs text-ink-fade">
                <span className="font-medium text-ink-soft">{t('sessionSearch.recentHeading')}</span>
                <span className="truncate">{t('sessionSearch.hint')}</span>
              </div>
              {recentSessions.map((session, index) => {
                const selected = index === clampedIndex
                const timestamp = sessionActivityTime(session)
                const title = String(session.title || '').trim() || t('nav.untitledSession')
                const isPinned = Number(session.pinnedAt) > 0
                return (
                  <button
                    key={session.id}
                    id={`session-search-option-${index}`}
                    data-search-index={index}
                    data-testid="session-search-recent-item"
                    role="option"
                    aria-selected={selected}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(index)}
                    onClick={() => openResult({ sessionId: session.id, messageId: '' })}
                    className={`flex w-full items-center gap-3 rounded-control px-3 py-2 text-left transition-colors ${selected ? 'bg-ink/[0.06] text-ink' : 'text-ink-soft hover:bg-paper-2'}`}
                  >
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-ink/10 text-ink-fade">
                      {isPinned ? <Pin className="h-3.5 w-3.5" strokeWidth={1.65} /> : <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    </div>
                    <span className="min-w-0 flex-1 truncate text-sm text-ink">{title}</span>
                    {timestamp > 0 && (
                      <span className="shrink-0 text-xs text-ink-fade tabular-nums">
                        {formatMessageTime(timestamp, lang) || new Date(timestamp).toLocaleDateString()}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
          {!loading && shownResults.map((result, index) => {
            const Icon = result.role === 'user' ? User : Bot
            const selected = index === clampedIndex
            const roleLabel = result.role === 'user' ? t('sessionSearch.roleUser') : t('sessionSearch.roleAssistant')
            return (
              <button
                key={`${result.sessionId}:${result.messageId}`}
                id={`session-search-option-${index}`}
                data-search-index={index}
                role="option"
                aria-selected={selected}
                type="button"
                onMouseEnter={() => setSelectedIndex(index)}
                onClick={() => openResult(result)}
                className={`w-full flex items-start gap-3 px-3 py-2.5 rounded-control text-left transition-colors ${selected ? 'bg-ink/[0.06]' : 'hover:bg-paper-2'}`}
              >
                <div className="w-7 h-7 rounded-md border border-ink/12 flex items-center justify-center text-ink-fade shrink-0">
                  <Icon className="w-3.5 h-3.5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-ink truncate">{result.sessionTitle}</span>
                    <span className="rounded bg-ink/[0.05] px-1.5 py-0.5 text-[0.625rem] text-ink-fade shrink-0">{roleLabel}</span>
                    <span className="ml-auto text-xs text-ink-fade shrink-0 tabular-nums">
                      {formatMessageTime(result.createdAt, lang) || new Date(result.createdAt).toLocaleDateString()}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-ink-soft line-clamp-2">
                    <HighlightedSnippet value={result.snippet} />
                  </p>
                </div>
              </button>
            )
          })}
        </div>
        <div className="flex items-center gap-3 border-t border-ink/10 bg-paper-2/40 px-4 py-2 text-xs text-ink-fade">
          <span><kbd className="font-mono">↑↓</kbd> {t('slash.navigate')}</span>
          <span><kbd className="font-mono">Enter</kbd> {t('sessionSearch.footerOpen')}</span>
          <span className="ml-auto"><kbd className="font-mono">Esc</kbd> {t('slash.close')}</span>
        </div>
        {error && (
          <div className="px-4 py-2 border-t border-ink-fade/30 text-xs text-ink-fade">
            {t('sessionSearch.localFallback')} · {error}
          </div>
        )}
    </Modal>
  )
}
