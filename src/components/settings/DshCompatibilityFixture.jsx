import { ShieldCheck } from 'lucide-react'

const FIXTURE_STATE_KEYS = Object.freeze({
  enabled: 'settings.dshFixtureEnabled',
  disabled: 'settings.dshFixtureDisabled',
  error: 'settings.dshFixtureError',
})

export function DshCompatibilityFixture({ compatibility, t }) {
  const { snapshot, error, loading, action, refresh, mutate } = compatibility
  const fixture = snapshot?.fixture
  const busy = loading || Boolean(action)
  return <div className="rounded-control border border-ink/10 p-3 space-y-2" data-testid="dsh-compatibility-fixture" aria-busy={busy}>
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-ink">
          <ShieldCheck className="h-4 w-4 text-ink-fade" aria-hidden="true" />{t('settings.dshFixtureTitle')}
        </h3>
        <p className="mt-1 text-xs leading-5 text-ink-soft">{t('settings.dshFixtureDescription')}</p>
      </div>
      <button type="button" className="settings-action-button" disabled={busy} onClick={refresh} data-testid="dsh-fixture-refresh">{t('settings.dshFixtureRefresh')}</button>
    </div>
    {loading && <p role="status" className="text-xs text-ink-fade">{t('settings.dshFixtureLoading')}</p>}
    {error && <p role="alert" className="text-xs text-danger">{t(error === 'action' ? 'settings.dshFixtureActionUnknown' : 'settings.dshFixtureStatusUnknown')}</p>}
    {fixture && <>
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs leading-5">
        <dt className="text-ink-fade">{t('settings.dshFixtureIdentity')}</dt>
        <dd className="break-all font-mono text-ink">{fixture.name} · {fixture.version}</dd>
        <dt className="text-ink-fade">{t('settings.dshFixtureTool')}</dt>
        <dd className="break-all font-mono text-ink">{fixture.toolName}</dd>
        <dt className="text-ink-fade">{t('settings.dshFixtureState')}</dt>
        <dd role="status" data-testid="dsh-fixture-state" className={fixture.state === 'enabled' ? 'text-success' : fixture.state === 'error' ? 'text-danger' : 'text-ink-soft'}>{action ? t('settings.dshFixtureWorking') : t(FIXTURE_STATE_KEYS[fixture.state])}</dd>
      </dl>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs leading-5 text-ink-fade">{t('settings.dshFixtureSessionScope')}</span>
        {fixture.state === 'disabled'
          ? <button type="button" className="settings-action-button settings-action-button-primary" onClick={() => mutate('enable')} disabled={busy} data-testid="dsh-fixture-enable">{t('settings.dshFixtureEnable')}</button>
          : <button type="button" className="settings-action-button" onClick={() => mutate('uninstall')} disabled={busy} data-testid="dsh-fixture-uninstall">{t('settings.dshFixtureUninstall')}</button>}
      </div>
    </>}
  </div>
}
