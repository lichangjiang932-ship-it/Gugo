import { useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight, Check, ClipboardList, Copy, Eye, FileCheck2, Files, GitCompare, ListChecks, Search, TriangleAlert, X,
} from 'lucide-react'
import FileTypeGlyph from '../../../components/FileTypeGlyph.jsx'
import Modal from '../../../components/Modal.jsx'
import { copyTextToClipboard } from '../../../lib/clipboard.js'
import { formatMessageTime } from '../../../lib/messageTime.js'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { outcomeLabel, outcomeManifest, SECTIONS, sessionOutcomes } from './sessionOutcomes.js'

const SECTION_ICONS = { outputs: Files, changes: GitCompare, checks: ListChecks }
const PAGE = 24

function ResultRow({ row, time, reveal, preview, t }) {
  const name = row.name || t('workbench.untitledArtifact')
  const canPreview = Boolean(row.preview && preview)
  return (
    <li className="result-entry">
      <button type="button" className="result-record" onClick={() => canPreview ? preview(row.preview) : reveal(row.index)}
        title={canPreview ? t('workbench.outcome.preview', { name }) : t('workbench.outcome.source')}>
        <span className="result-symbol" aria-hidden="true">
          {row.section === 'checks' ? <FileCheck2 size={17} /> : <FileTypeGlyph name={name} size={19} />}
        </span>
        <span className="min-w-0 flex-1 text-left">
          <span className="block truncate text-ui font-medium text-ink" title={name}>{name}</span>
          <span className="flex min-w-0 items-center gap-2 text-xs text-ink-fade">
            {time && <span className="shrink-0 tabular-nums">{time}</span>}
            {row.detail && row.detail !== name && <span className="truncate" title={row.detail}>{row.detail}</span>}
          </span>
        </span>
        <span className="result-state" data-outcome={row.status}>{outcomeLabel(row, t)}</span>
        {canPreview && <Eye size={15} className="shrink-0 text-ink-fade" aria-hidden="true" />}
      </button>
      <button type="button" className="result-source" onClick={() => reveal(row.index)}
        title={t('workbench.outcome.source')} aria-label={t('workbench.outcome.source') + ' · ' + name}>
        <ArrowUpRight size={16} aria-hidden="true" />
      </button>
    </li>
  )
}

function CopyList({ data, latest, t }) {
  const [feedback, setFeedback] = useState(null)
  const text = useMemo(() => outcomeManifest(data, t, latest), [data, t, latest])
  async function copy() {
    try {
      await copyTextToClipboard(text)
      setFeedback({ text, key: 'copied' })
    } catch {
      setFeedback({ text, key: 'copyFailed' })
    }
  }
  const key = feedback?.text === text ? feedback.key : 'copy'
  return (
    <button type="button" onClick={copy} className="btn-ghost shrink-0 gap-1.5"
      disabled={!data.pending && !SECTIONS.some(section => data[section].length)}
      data-testid="results-copy" title={t('workbench.outcome.copyHint')} aria-live="polite">
      {key === 'copied' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
      {t(`workbench.outcome.${key}`)}
    </button>
  )
}

function ResultsDialog({ messages, workspacePath, sessionId, ownerScope, onClose, onOpenArtifact, onReveal }) {
  const { t, lang } = useT()
  const [latest, setLatest] = useState(false)
  const [selected, setSelected] = useState(null)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(PAGE)
  const search = useRef(null)
  const data = useMemo(() => sessionOutcomes({ messages, workspacePath, sessionId, ownerScope, latest }),
    [messages, workspacePath, sessionId, ownerScope, latest])
  const section = selected || SECTIONS.find(key => data[key].length) || 'outputs'
  const needle = query.trim().toLowerCase()
  const rows = data[section].filter(row => !needle ||
    [row.name, row.detail, outcomeLabel(row, t)].some(value => value?.toLowerCase().includes(needle)))
  const reveal = index => { onClose(); onReveal(index) }
  const preview = onOpenArtifact && (payload => { onClose(); onOpenArtifact(payload) })
  const select = key => { setSelected(key); setQuery(''); setLimit(PAGE) }

  return (
    <Modal initialFocusRef={search} ariaLabelledby="results-heading" onClose={onClose}
      className="max-w-[720px] overflow-hidden" testId="session-results-dialog">
      <div className="results-view">
        <header className="flex flex-wrap items-center gap-2.5 px-5 py-4">
          <span className="rounded-xl bg-accent/10 p-2 text-accent-ink"><ClipboardList size={19} aria-hidden="true" /></span>
          <h2 id="results-heading" className="mr-auto font-semibold">{t('workbench.outcome.title')}</h2>
          <div className="flex rounded-control bg-ink/5 p-1 text-xs">
            {['all', 'latest'].map((key, index) => (
              <button type="button" key={key} aria-pressed={latest === Boolean(index)}
                onClick={() => { setLatest(Boolean(index)); select(null) }}
                className={`rounded-md px-2.5 py-1.5 ${latest === Boolean(index) ? 'bg-paper text-accent-ink shadow-sm' : 'text-ink-soft'}`}>
                {t(`workbench.outcome.${key}`)}
              </button>
            ))}
          </div>
          <button type="button" className="rounded-control p-2 hover:bg-ink/5" onClick={onClose}
            aria-label={t('workbench.outcome.close')}><X size={16} aria-hidden="true" /></button>
        </header>
        <div className="results-categories" role="group" aria-label={t('workbench.outcome.allSections')}>
          {SECTIONS.map(key => {
            const Icon = SECTION_ICONS[key]
            return (
              <button type="button" key={key} data-testid={`results-${key}`} aria-pressed={section === key} onClick={() => select(key)}>
                <Icon size={16} aria-hidden="true" /><span>{t(`workbench.outcome.${key}`)}</span>
                <strong className="tabular-nums">{data[key].length}</strong>
              </button>
            )
          })}
        </div>
        {data.pending && (
          <button type="button" onClick={() => reveal(data.pending.index)} data-testid="results-pending"
            className="mx-5 mt-3 flex items-center gap-2 rounded-control bg-warning/10 px-3 py-2 text-left text-xs leading-5 text-warning">
            <TriangleAlert size={15} aria-hidden="true" />{t('workbench.outcome.unresolved', data.pending)}
            <ArrowUpRight size={15} className="ml-auto" aria-hidden="true" />
          </button>
        )}
        <div className="results-search mx-5 mb-2 mt-3 flex items-center gap-2 rounded-control border border-ink/10 px-3">
          <Search size={15} className="shrink-0 text-ink-fade" aria-hidden="true" />
          <input type="search" ref={search} className="min-w-0 flex-1 bg-transparent py-2 text-ui" value={query}
            onChange={event => { setQuery(event.target.value); setLimit(PAGE) }}
            aria-label={t('workbench.outcome.search')} placeholder={t('workbench.outcome.search')} />
        </div>
        <p className="mb-2 px-5 text-xs leading-5 text-ink-soft">{t(`workbench.outcome.sectionNote_${section}`)}</p>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3" key={JSON.stringify([section, latest, query])}>
          {!rows.length && <p className="py-9 text-center text-ui text-ink-fade" role="status">
            {t(needle ? 'workbench.outcome.noMatches' : `workbench.outcome.empty_${section}`)}
          </p>}
          <ul>{rows.slice(0, limit).map((row, i) => (
            <ResultRow key={`${row.index}:${i}`} row={{ ...row, section }} t={t}
              time={formatMessageTime(messages[row.index]?.timestamp, lang)} reveal={reveal} preview={preview} />
          ))}</ul>
          {rows.length > limit && <button type="button" className="btn-ghost mt-2 w-full" onClick={() => setLimit(limit + PAGE)}>
            {t('workbench.outcome.more')}
          </button>}
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-ink/10 px-5 py-3">
          <p className="min-w-[150px] flex-1 text-xs leading-5 text-ink-soft">{t('workbench.outcome.historyNote')}</p>
          <CopyList data={data} latest={latest} t={t} />
        </footer>
      </div>
    </Modal>
  )
}

export default function SessionResults(props) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const label = t('workbench.outcome.title')
  return (
    <>
      <button type="button" data-testid="session-results-open" title={label} aria-label={label} aria-haspopup="dialog"
        className="chat-chrome-button result-open" onClick={() => setOpen(true)}>
        <ClipboardList size={16} strokeWidth={1.75} aria-hidden="true" /><span>{t('workbench.outcome.short')}</span>
      </button>
      {open && <ResultsDialog {...props} onClose={() => setOpen(false)} />}
    </>
  )
}
