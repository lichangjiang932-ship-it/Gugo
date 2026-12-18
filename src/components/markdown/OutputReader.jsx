import { useRef, useState, useEffect } from 'react'
import { Check, Copy, Table2, X } from 'lucide-react'
import { useT } from '../../i18n/I18nProvider.jsx'
import { copyTextToClipboard } from '../../lib/clipboard.js'
import Modal from '../Modal.jsx'

function cellValue(cell) {
  const value = cell.textContent.replace(/[\t\n\r]+/gu,' ').trim()
  // Text pasted into a spreadsheet should not become a formula.
  return /^[=+@-]/u.test(value) && !/^-?\d+(?:\.\d+)?$/u.test(value) ? "'" + value : value
}

export function OutputTable({ children, streaming }) {
  const { t } = useT()
  const box = useRef(null)
  const [result, setResult] = useState('')
  useEffect(() => {
    if (!result) return
    const timer = setTimeout(() => setResult(''), 1800)
    return () => clearTimeout(timer)
  }, [result])
  async function copy() {
    const table = box.current.querySelector('table')
    const text = Array.from(table.rows, row => Array.from(row.cells, cellValue).join('\t')).join('\n')
    try {
      await copyTextToClipboard(text)
      setResult('chatMessages.copied')
    } catch { setResult('chatMessages.copyFailed') }
  }
  return <div className="output-table not-prose" ref={box}>
    <div className="output-table-heading">
      <span><Table2 size={14} aria-hidden="true"/>{t('codeBlock.table')}</span>
      {!streaming && <button type="button" data-testid="output-copy-table" onClick={copy} aria-live="polite">
        {result === 'chatMessages.copied' ? <Check size={14} /> : <Copy size={14} />}
        {t(result || 'codeBlock.tableCopy')}
      </button>}
    </div>
    <div className="output-table-scroll overflow-x-auto" tabIndex={0} role="region" aria-label={t('codeBlock.table')}>{children}</div>
  </div>
}

export function CodeReader({ language, count, children, onClose, copy, copyLabel }) {
  const { t } = useT()
  const scroll = useRef(null)
  const [number, setNumber] = useState(1)
  function jump(event) {
    event.preventDefault()
    const line = Number(event.currentTarget.elements.line.value)
    if (!Number.isInteger(line) || line < 1 || line > count) return
    setNumber(line)
    const viewport = scroll.current
    const lineHeight = parseFloat(window.getComputedStyle(viewport).lineHeight)
    viewport.scrollTop = Math.max(0, (line - 3) * lineHeight)
  }
  return <Modal testId="code-reader" className="studio-code-reader" ariaLabel={t('codeBlock.focus')} onClose={onClose}>
    <header>
      <strong className="truncate">{language}</strong>
      <form onSubmit={jump}>
        <label><span>{t('codeBlock.line')}</span>
          <input type="number" name="line" min={1} max={count} defaultValue={1} aria-label={t('codeBlock.line')} />
        </label>
        <span>/ {count}</span>
        <button type="submit" title={t('codeBlock.line')} aria-label={t('codeBlock.line')}>↵</button>
      </form>
      <button type="button" onClick={copy} title={copyLabel} aria-label={copyLabel}><Copy size={15} /><span>{copyLabel}</span></button>
      <button type="button" onClick={onClose} data-testid="code-reader-close" title={t('codeBlock.close')} aria-label={t('codeBlock.close')}><X size={17} /></button>
    </header>
    <div className="studio-code-canvas chat-code-block" data-short={count < 13 || undefined} tabIndex={0} ref={scroll} style={{ '--reader-line': number - 1 }}>
      <div className="studio-line-numbers" aria-hidden="true">{Array.from({length:count},(_,i)=>i+1).join('\n')}</div>
      <pre>{children}</pre>
    </div>
  </Modal>
}
