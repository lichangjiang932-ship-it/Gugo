import { useEffect, useState } from 'react'
import { BookOpen, ChevronLeft, ChevronRight, ExternalLink, Search } from 'lucide-react'
import { listDshPluginCatalogApi } from '../../lib/pluginClient.js'
import { DshCompatibilityFixture } from './DshCompatibilityFixture.jsx'
import { DshManifestInspectionSettings } from './DshManifestInspectionSettings.jsx'
import useDshPluginCompatibility from './useDshPluginCompatibility.js'

const STAGE_KEYS = Object.freeze({
  'static-recognized': 'settings.dshCatalogStaticRecognized',
  'tool-verified': 'settings.dshCatalogToolVerified',
  integrated: 'settings.dshCatalogIntegrated',
})

function catalogStageKey(plugin, entries) {
  const evidence = entries?.find(item => item.name === plugin.name && item.version === plugin.version)
  return evidence ? STAGE_KEYS[evidence.stage] : 'settings.dshCatalogBrowseOnly'
}

function localText(value, language) {
  return typeof value?.[language] === 'string' ? value[language] : value?.en || ''
}

function catalogSourceUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return ''
    if (url.hostname === 'github.com' && /^\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/?$/.test(url.pathname)) return url.href
    if (url.hostname === 'www.npmjs.com' && /^\/package\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(url.pathname)) return url.href
  } catch { /* Ignore an invalid catalog source rather than creating a link. */ }
  return ''
}

export function DshPluginCatalogSettings({ t, onRuntimeChanged }) {
  const compatibility = useDshPluginCompatibility(onRuntimeChanged)
  const [input, setInput] = useState('')
  const [request, setRequest] = useState(null)
  const [state, setState] = useState(null)
  const language = t('settings.dshCatalogLanguage') === 'zh' ? 'zh' : 'en'
  useEffect(() => {
    if (!request) return undefined
    const controller = new AbortController()
    listDshPluginCatalogApi({ ...request, signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted) setState({ request, data })
      }, cause => {
        if (!controller.signal.aborted) setState({ request, error: cause?.code || 'DSH_CATALOG_FETCH_FAILED' })
      })
    return () => controller.abort()
  }, [request])

  const submit = (query, category, page = 1) => setRequest({ query, category, page })
  const current = state?.request === request ? state : null
  const data = current?.data
  const busy = request !== null && !current
  const open = Boolean(request)
  const category = request?.category || ''
  const error = current?.error

  return <div className="px-4 py-3 space-y-3" data-testid="dsh-plugin-catalog">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex gap-2 items-center text-sm font-medium text-ink">
          <BookOpen className="h-4 w-4 text-ink-fade" aria-hidden="true" />
          {t('settings.dshCatalogTitle')}
        </div>
        <p className="mt-1 text-xs leading-5 text-ink-fade">{t('settings.dshCatalogDescription')}</p>
      </div>
      {!open && <button type="button" className="settings-action-button shrink-0" onClick={() => submit('', '')}>{t('settings.dshCatalogBrowse')}</button>}
    </div>
    <DshCompatibilityFixture compatibility={compatibility} t={t} />
    <DshManifestInspectionSettings t={t} />
    {open && <>
      <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
        event.preventDefault()
        submit(input.trim(), category)
      }}>
        <input type="search" maxLength={120} value={input} onChange={event => setInput(event.target.value)}
          aria-label={t('settings.dshCatalogSearch')} placeholder={t('settings.dshCatalogSearch')}
          className="h-8 min-w-0 flex-1 rounded-control border border-ink/10 bg-paper px-2 text-sm outline-none focus:border-accent/60" />
        <button type="submit" className="settings-action-button" disabled={busy}>
          <Search className="h-3.5 w-3.5" />{t('settings.dshCatalogSearchButton')}
        </button>
        <select aria-label={t('settings.dshCatalogCategory')} value={category}
          className="min-w-0 h-8 max-w-full rounded-control border border-ink/10 bg-paper px-2 text-xs"
          onChange={event => submit(input.trim(), event.target.value)} disabled={busy}>
          <option value="">{t('settings.dshCatalogAllCategories')}</option>
          {(state?.data?.categories || []).map(item => <option key={item.id} value={item.id}>{localText(item.title, language)}</option>)}
        </select>
      </form>
      {busy && <p role="status" className="text-xs text-ink-fade">{t('settings.dshCatalogLoading')}</p>}
      {error && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control border border-ink/10 p-2 text-xs text-ink-soft">
        <span>{t(error === 'DSH_CATALOG_OFFLINE_BLOCKED' ? 'settings.dshCatalogOffline' : 'settings.dshCatalogFailed')}</span>
        <button type="button" className="settings-action-button" onClick={() => submit(request.query, category, request.page)}>{t('settings.dshCatalogRetry')}</button>
      </div>}
      {data && <div className="space-y-2">
        <p role="status" className="text-xs text-ink-fade">{t('settings.dshCatalogResults', { count: data.total, page: data.page, pages: data.pageCount })}</p>
        {data.skipped > 0 && <p className="text-xs text-ink-fade">{t('settings.dshCatalogSkipped', { count: data.skipped })}</p>}
        {!data.plugins.length && <p className="text-xs text-ink-fade">{t('settings.dshCatalogEmpty')}</p>}
        <div className="divide-y divide-ink/10 rounded-control border border-ink/10 overflow-hidden">
          {data.plugins.map(plugin => {
            const source = catalogSourceUrl(plugin.sourceUrl)
            const categoryTitle = data.categories.find(item => item.id === plugin.category)?.title
            return <article key={`${plugin.name}@${plugin.version}`} className="p-3 space-y-1.5" data-testid="dsh-catalog-plugin">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h3 className="min-w-0 break-words text-sm font-medium text-ink">{localText(plugin.title, language)}</h3>
                <span className="shrink-0 rounded-full border border-ink/10 bg-paper-2 px-2 py-0.5 text-xs text-ink-fade">{t(catalogStageKey(plugin, compatibility.snapshot?.entries))}</span>
              </div>
              <div className="text-xs text-ink-fade break-all">{plugin.name} · {plugin.version}{categoryTitle ? ' · ' + localText(categoryTitle, language) : ''}</div>
              {plugin.dshRange && <p className="text-xs text-ink-fade break-all">DSH: {plugin.dshRange}</p>}
              {localText(plugin.description, language) && <p className="text-xs leading-5 text-ink-soft [overflow-wrap:anywhere]">{localText(plugin.description, language)}</p>}
              {source && <a className="inline-flex items-center gap-1 text-xs text-accent-ink hover:underline" href={source} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-3 w-3" />{t('settings.dshCatalogSource')}</a>}
            </article>
          })}
        </div>
        <div className="flex justify-end items-center gap-2">
          <button type="button" aria-label={t('settings.dshCatalogPrevious')} className="settings-action-button" disabled={data.page <= 1} onClick={() => submit(request.query, category, data.page - 1)}><ChevronLeft className="h-3.5 w-3.5" /></button>
          <span className="text-xs text-ink-fade">{data.page} / {data.pageCount}</span>
          <button type="button" aria-label={t('settings.dshCatalogNext')} className="settings-action-button" disabled={data.page >= data.pageCount} onClick={() => submit(request.query, category, data.page + 1)}><ChevronRight className="h-3.5 w-3.5" /></button>
        </div>
      </div>}
      <p className="text-xs text-ink-fade">{t('settings.dshCatalogAttribution')}</p>
    </>}
  </div>
}
