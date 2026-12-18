import { useRef, useState } from 'react'
import { ArrowDownLeft, ClipboardList, X } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import { useT } from '../../../i18n/I18nProvider.jsx'

const FIELDS = ['objective', 'constraints', 'acceptance']

// A brief is plain user-authored text, not a permission setting or a host
// completion contract. The composer remains the only place that can send it.
export default function TaskBriefDialog({ draft, onApply, onClose }) {
  const { t } = useT()
  const [initial] = useState(draft)
  const [mode, setMode] = useState('verify')
  const [fields, setFields] = useState({ objective: initial, constraints: '', acceptance: '' })
  const focus = useRef(null)
  function apply(event) {
    event.preventDefault()
    if (!fields.objective.trim()) return
    const sections = FIELDS.filter(key => fields[key].trim()).map(key =>
      `${t(`welcome.${key}`)}\n${fields[key].trim()}`)
    onApply([...sections, t(`welcome.${mode}Instruction`)].join('\n\n'), initial)
  }
  return (
    <Modal initialFocusRef={focus} onClose={onClose} closeOnBackdrop={false}
      className="max-w-[550px] overflow-hidden" ariaLabelledby="brief-heading" testId="task-brief-dialog">
      <form onSubmit={apply} className="flex max-h-[88dvh] flex-col">
        <header className="flex items-center gap-2.5 border-b border-ink/10 px-5 py-4">
          <ClipboardList className="text-accent-ink" size={19} aria-hidden="true" />
          <h2 id="brief-heading" className="flex-1 font-semibold">{t('welcome.plan')}</h2>
          <button type="button" aria-label={t('welcome.cancel')} className="rounded-control p-2 text-ink-soft hover:bg-ink/5" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="space-y-4 overflow-y-auto px-5 py-4">
          {FIELDS.map((key, index) => (
            <label key={key} className="block text-ui font-medium">
              {t(`welcome.${key}`)}
              {index > 0 && <span className="ml-2 text-xs font-normal text-ink-fade">{t('welcome.optional')}</span>}
              <textarea ref={index === 0 ? focus : undefined} name={key} required={index === 0}
                rows={index === 0 ? 3 : 2} className="input mt-1.5 block resize-y py-2 font-normal leading-6"
                value={fields[key]} onChange={event => setFields({ ...fields, [key]: event.target.value })}
                placeholder={t(`welcome.${key}Example`)} />
            </label>
          ))}
          <fieldset className="flex flex-wrap gap-x-5 gap-y-2 text-ui">
            <legend className="mb-2 font-medium">{t('welcome.mode')}</legend>
            {['verify', 'planOnly'].map(value => (
              <label key={value} className="inline-flex items-center gap-2 text-ink-soft">
                <input type="radio" name="mode" value={value} checked={mode === value}
                  className="accent-accent" onChange={() => setMode(value)} />
                {t(`welcome.${value}`)}
              </label>
            ))}
          </fieldset>
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-ink/10 px-5 py-4">
          <p className="max-w-xs text-xs text-ink-soft">{t('welcome.review')}</p>
          <button type="submit" disabled={!fields.objective.trim()} className="btn-primary gap-2">
            <ArrowDownLeft size={15} aria-hidden="true" />{t('welcome.insert')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
