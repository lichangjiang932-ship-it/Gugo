import { useEffect, useRef, useState } from 'react'
import { FileSearch } from 'lucide-react'
import { dshManifestBytes, DSH_MANIFEST_MAX_BYTES, inspectDshManifestApi } from '../../lib/dshManifestInspectionClient.js'
import { DshManifestInspectionResult } from './DshManifestInspectionResult.jsx'

export function DshManifestInspectionSettings({ t }) {
  const [manifest, setManifest] = useState('')
  const [reading, setReading] = useState(false)
  const [working, setWorking] = useState(false)
  const [inputError, setInputError] = useState('')
  const [requestError, setRequestError] = useState('')
  const [result, setResult] = useState(null)
  const readingRef = useRef(false)
  const readRevision = useRef(0)
  const requestRef = useRef(null)

  useEffect(() => () => {
    readRevision.current++
    requestRef.current?.abort()
  }, [])

  const clearResult = () => { setResult(null); setRequestError('') }
  const replaceInput = (value) => {
    clearResult()
    if (dshManifestBytes(value) > DSH_MANIFEST_MAX_BYTES) {
      setManifest('')
      setInputError('dshManifestTooLarge')
    } else {
      setManifest(value)
      setInputError('')
    }
  }

  const readFile = async event => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file || readingRef.current || requestRef.current) return
    clearResult()
    setManifest('')
    if (!Number.isSafeInteger(file.size) || file.size > DSH_MANIFEST_MAX_BYTES) {
      setInputError('dshManifestTooLarge')
      return
    }
    const revision = ++readRevision.current
    readingRef.current = true
    setReading(true)
    setInputError('')
    try {
      const text = await file.text()
      if (revision === readRevision.current) replaceInput(text)
    } catch {
      if (revision === readRevision.current) setInputError('dshManifestReadFailed')
    } finally {
      if (revision === readRevision.current) {
        readingRef.current = false
        setReading(false)
      }
    }
  }

  const inspect = async event => {
    event.preventDefault()
    if (requestRef.current || readingRef.current || inputError || !manifest.trim()) return
    const controller = new AbortController()
    requestRef.current = controller
    setWorking(true)
    clearResult()
    try {
      const inspection = await inspectDshManifestApi(manifest, { signal: controller.signal })
      if (!controller.signal.aborted) setResult(inspection)
    } catch (cause) {
      if (!controller.signal.aborted) setRequestError(
        cause?.status === 413 || cause?.code === 'DSH_MANIFEST_TOO_LARGE' ? 'dshManifestTooLarge'
          : cause?.status === 401 || cause?.status === 403 ? 'dshManifestLocalOnly' : 'dshManifestRequestFailed')
    } finally {
      if (!controller.signal.aborted) {
        requestRef.current = null
        setWorking(false)
      }
    }
  }

  const busy = working || reading
  return <details className="rounded-control border border-ink/10 p-3" data-testid="dsh-manifest-inspector">
    <summary className="cursor-pointer select-none text-sm font-medium text-ink">
      <span className="inline-flex items-center gap-1.5"><FileSearch className="h-4 w-4 text-ink-fade" aria-hidden="true" />{t('settings.dshManifestTitle')}</span>
    </summary>
    <div className="mt-3 space-y-3">
      <p className="text-xs leading-5 text-ink-soft">{t('settings.dshManifestIntro')}</p>
      <form className="space-y-2" onSubmit={inspect} aria-busy={busy}>
        <label className="block text-xs text-ink-soft">
          <span className="mb-1 block">{t('settings.dshManifestChooseFile')}</span>
          <input type="file" accept=".json,application/json" onChange={readFile} disabled={busy}
            className="block max-w-full text-xs text-ink-soft file:mr-2 file:rounded-control file:border file:border-ink/10 file:bg-paper file:px-2 file:py-1 file:text-xs file:text-ink disabled:opacity-50"
            data-testid="dsh-manifest-file" />
        </label>
        <label className="block text-xs text-ink-soft">
          <span className="mb-1 block">{t('settings.dshManifestPaste')}</span>
          <textarea rows={5} value={manifest} onChange={event => replaceInput(event.target.value)} disabled={busy}
            className="w-full resize-y rounded-control border border-ink/10 bg-paper p-2 font-mono text-xs outline-none focus:border-accent/60"
            placeholder={'{"name":"example","version":"1.0.0","dsh":{}}'} data-testid="dsh-manifest-text" />
        </label>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-ink-fade">{t('settings.dshManifestSizeHint')}</span>
          <button type="submit" disabled={busy || Boolean(inputError) || !manifest.trim()} className="settings-action-button settings-action-button-primary" data-testid="dsh-manifest-inspect">
            {t(working ? 'settings.dshManifestChecking' : reading ? 'settings.dshManifestReading' : 'settings.dshManifestCheck')}
          </button>
        </div>
        {(inputError || requestError) && <p role="alert" className="text-xs text-danger">{t(`settings.${inputError || requestError}`)}</p>}
      </form>
      {result && <DshManifestInspectionResult inspection={result} t={t} />}
    </div>
  </details>
}
