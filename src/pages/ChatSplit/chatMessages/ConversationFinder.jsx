import { useEffect, useMemo, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { formatMessageDateTime } from '../../../lib/messageTime.js'
import useSessionHistory from './useSessionHistory.js'
import { findConversationMessages } from './findConversationMessages.js'

const PAGE = 30

export default function ConversationFinder({ messages, onReveal }) {
  const [open, setOpen] = useState(false)
  const { t } = useT()
  useEffect(() => {
    function shortcut(event) {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.defaultPrevented
        || event.isComposing || event.key?.toLowerCase() !== 'f') return
      if (document.querySelector('[aria-modal="true"]') || event.target?.closest?.('[data-testid="right-workbench"], [role="dialog"]')) return
      event.preventDefault()
      setOpen(true)
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])
  const label = t('chatMessages.findHere')
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-label={label} aria-keyshortcuts="Control+F Meta+F"
        title={label} className="chat-chrome-button inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-ink/75 hover:bg-ink/[0.06]"
        onClick={() => setOpen(true)}>
        <Search size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      {open && <SessionFindDialog messages={messages} onClose={() => setOpen(false)} onReveal={onReveal} />}
    </>
  )
}

function SessionFindDialog(props) {
  const history = useSessionHistory({})
  return <FindDialog {...props} {...history} />
}

export function FindDialog({ messages, onReveal, onClose, remaining, load }) {
  const { t, lang } = useT()
  const input = useRef(null)
  const list = useRef(null)
  const [query, setQuery] = useState('')
  const [historyState, setHistoryState] = useState('idle')
  const partial = remaining > 0 && Boolean(query.trim())
  const loading = historyState === 'loading'
  const [role, setRole] = useState('all')
  const [limit, setLimit] = useState(PAGE)
  const [cache] = useState(() => new WeakMap())
  const results = useMemo(() => findConversationMessages(messages, query, role, limit + 1, cache), [messages, query, role, limit, cache])
  const label = t('chatMessages.findHere')

  async function searchHistory(full) {
    setHistoryState('loading')
    const loaded = await load(full)
    setHistoryState(loaded ? 'idle' : 'failed')
  }

  function navigate(event) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = [...list.current.querySelectorAll('button')]
    if (!buttons.length) return
    event.preventDefault()
    const current = buttons.indexOf(event.target)
    const index = current + (event.key === 'ArrowDown' ? 1 : -1)
    if (index < 0) input.current.focus()
    else buttons[Math.min(index, buttons.length - 1)].focus()
  }

  function jump(index) {
    onClose()
    onReveal(index)
  }

  return (
    <Modal initialFocusRef={input} ariaLabel={label} onClose={onClose} className="max-w-xl">
      <div className="flex max-h-[76dvh] flex-col">
        <div className="flex items-center gap-3 px-4 py-3">
          <Search size={18} className="text-ink-soft" aria-hidden="true" />
          <input ref={input} value={query} type="search" maxLength={250} aria-label={label} placeholder={label}
            className="min-w-0 flex-1 rounded-control bg-transparent px-1 py-1.5 text-ui"
            onChange={e => { setQuery(e.target.value); setLimit(PAGE) }}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && results.length) jump(results[0].index)
              else navigate(e)
            }} />
          <button type="button" className="rounded-control p-2 hover:bg-ink/5" aria-label={t('chatMessages.findClose')} onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-b border-ink/10 px-4 pb-3">
          {['all', 'user', 'assistant'].map(key => (
            <button key={key} type="button" aria-pressed={role === key} className={`rounded-pill px-3 py-1.5 text-xs ${role === key ? 'bg-accent/10 font-medium text-accent-ink' : 'text-ink-soft hover:bg-ink/5'}`}
              onClick={() => { setRole(key); setLimit(PAGE) }}>{t(`chatMessages.findRole_${key}`)}</button>
          ))}
          <span className="ml-auto text-xs tabular-nums text-ink-fade" role="status">
            {query.trim() && t('chatMessages.findCount', { count: results.length > limit ? `${limit}+` : results.length })}
          </span>
        </div>
        <div ref={list} className="overflow-y-auto p-2" key={JSON.stringify([role, query])}>
          {!results.length && !partial && <p className="p-6 text-center text-ui text-ink-soft">{t(query.trim() ? 'chatMessages.findNone' : 'chatMessages.findHint')}</p>}
          {results.slice(0, limit).map(hit => (
            <button type="button" key={hit.index} onKeyDown={navigate} onClick={() => jump(hit.index)}
              className="block w-full rounded-control px-3 py-3 text-left hover:bg-ink/5 focus-visible:bg-ink/5">
              <span className="mb-1 flex items-center justify-between text-xs text-ink-soft">
                {t(`chatMessages.findRole_${hit.role}`)}<span>{formatMessageDateTime(hit.timestamp, lang)}</span>
              </span>
              <span className="break-words text-ui leading-6 text-ink">{hit.before}<mark className="rounded bg-warning/25 text-ink">{hit.match}</mark>{hit.after}</span>
            </button>
          ))}
          {results.length > limit && <button type="button" className="btn-ghost w-full" onKeyDown={navigate} onClick={() => setLimit(limit + PAGE)}>{t('chatMessages.findMore')}</button>}
        </div>
        {partial && (
          <div className="flex flex-wrap items-center gap-2 border-t border-ink/10 px-4 py-3 text-xs">
            <span role="status" className="mr-auto text-ink-soft">
              {loading ? t('chatMessages.findLoading') : t('chatMessages.findRemaining', { count: remaining })}
            </span>
            <button type="button" className="btn-ghost" disabled={loading} onClick={() => searchHistory(false)}>
              {t('chatMessages.findEarlier')}
            </button>
            <button type="button" className="btn-ghost" disabled={loading} onClick={() => searchHistory(true)}>
              {t('chatMessages.findAllHistory')}
            </button>
            {historyState === 'failed' && <p role="alert" className="w-full">{t('chatMessages.findLoadFailed')}</p>}
          </div>
        )}
      </div>
    </Modal>
  )
}
