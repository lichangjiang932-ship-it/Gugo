import { useMemo, useState } from 'react'
import { ArrowDownLeft, History, X } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { historyTitle, projectBrief, recentProjectSessions } from './projectContinuity.js'

export default function ProjectContinuity({ history, workspacePath, draft, onInsert }) {
  const { lang, t } = useT()
  const [selected, setSelected] = useState('')
  const { sessions, agentId, userId, ownerScope, activeSessionId } = history
  const recent = useMemo(() => recentProjectSessions({ sessions, agentId, userId, ownerScope, activeSessionId }, workspacePath),
    [sessions, agentId, userId, ownerScope, activeSessionId, workspacePath])
  const session = recent.find(item => item.id === selected)
  const brief = useMemo(() => session ? projectBrief(session, t, lang) : null, [session, t, lang])
  const hasDraft = Boolean(draft || history.hasAttachments)
  if (!recent.length) return null
  const close = () => setSelected('')
  return (
    <>
      <button type="button" aria-haspopup="dialog" className="inline-flex min-h-9 items-center gap-1.5 rounded-control px-2 text-ui text-ink-soft hover:bg-ink/5"
        data-testid="project-history-open" onClick={() => setSelected(recent[0].id)}>
        <History size={16} aria-hidden="true" />{t('welcome.history')}
      </button>
      {brief && (
        <Modal ariaLabelledby="project-history-title" className="max-w-[590px]" onClose={close}>
          <div className="flex max-h-[86dvh] flex-col">
            <header className="flex items-center gap-2.5 border-b border-ink/10 px-5 py-4">
              <History size={18} className="text-accent-ink" aria-hidden="true" />
              <h2 className="flex-1 font-semibold" id="project-history-title">{t('welcome.history')}</h2>
              <button type="button" aria-label={t('welcome.closeHistory')} className="rounded-control p-2 hover:bg-ink/5" onClick={close}>
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <div className="space-y-3 overflow-y-auto px-5 py-4 text-ui">
              <label className="block font-medium">
                {t('welcome.historySelect')}
                <select className="input mt-2 block truncate" value={selected} onChange={event => setSelected(event.target.value)}>
                  {recent.map(item => <option key={item.id} value={item.id}>{historyTitle(item, t)}</option>)}
                </select>
              </label>
              <p className="break-all text-xs text-ink-soft">{workspacePath}</p>
              <div className="whitespace-pre-wrap rounded-xl border border-ink/10 bg-paper-2/60 p-4 leading-6 [overflow-wrap:anywhere]" data-testid="project-history-preview">{brief.text}</div>
              <p role="status" className={`text-xs leading-5 ${brief.canDraft ? 'text-ink-soft' : 'text-warning'}`}>
                {t(brief.canDraft ? 'welcome.historyReview' : 'welcome.historyOriginalOnly')}
                {hasDraft && ' ' + t('welcome.historyDraftProtected')}
              </p>
            </div>
            <footer className="flex flex-wrap justify-end gap-2 border-t border-ink/10 px-5 py-4">
              <button type="button" className="btn-ghost" disabled={hasDraft} onClick={() => history.open(session.id)}>{t('welcome.historyOpen')}</button>
              {brief.canDraft && <button type="button" className="btn-primary gap-1.5" data-testid="project-history-insert"
                onClick={() => { close(); onInsert(brief.text) }}>
                <ArrowDownLeft size={16} aria-hidden="true" />{t('welcome.insert')}
              </button>}
            </footer>
          </div>
        </Modal>
      )}
    </>
  )
}
