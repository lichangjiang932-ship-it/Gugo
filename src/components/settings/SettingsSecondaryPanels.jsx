import {
  Mic,
  RotateCcw,
  Shield,
  ShieldCheck,
  Users,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { readDesktopPetVisible, writeDesktopPetVisible } from '../../lib/chatUiPreferences.js'
import { hydrateDesktopPetPreferences, readDesktopPetPreferences, validateDesktopPetImage, writeDesktopPetPreferences } from '../../lib/desktopPetPreferences.js'
import IntegrationsPanel from '../IntegrationsPanel.jsx'
import {
  SettingsGroup,
  SettingsPanel,
  SettingsRow,
  SettingsSegmented,
  SettingsToggle,
} from './SettingsPrimitives.jsx'

export { SettingsPluginsPanel } from './SettingsPluginsPanel.jsx'

export function SettingsPermissionsPanel({ navigate, t, state, enabledPermCount }) {
  return (
    <SettingsPanel title={t('nav.permissions')} description={t('settings.permissionsSubtitle')}>
      <SettingsGroup>
        <SettingsRow title={t('settings.permissionCardTitle')} description={t('settings.permissionCardDescription')}>
          <span className="settings-inline-status">
            {t('settings.permissionsEnabledCount', { enabled: enabledPermCount, total: state.permissions.length })}
          </span>
          <button type="button" onClick={() => navigate('/permissions')} className="settings-action-button">
            <ShieldCheck className="h-3.5 w-3.5" />
            {t('settings.openPermissions')}
          </button>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title={t('settings.policySummary')} description={t('settings.policySummaryHint')}>
        {state.permissions.map((permission) => {
          const Icon = permission.id === 'mic' ? Mic : Shield
          return (
            <SettingsRow key={permission.id} title={permission.name} description={permission.code}>
              <Icon className="h-3.5 w-3.5 text-ink-fade" aria-hidden="true" />
              <span className={permission.enabled ? 'text-xs text-success' : 'text-xs text-ink-fade'}>
                {t(permission.enabled ? 'settings.policyAllowed' : 'settings.policyBlocked')}
              </span>
            </SettingsRow>
          )
        })}
      </SettingsGroup>
    </SettingsPanel>
  )
}

export function SettingsAppearancePanel({ t, state, dispatch }) {
  const themeOptions = [
    { value: 'light', label: t('settings.themeLight') },
    { value: 'white', label: t('settings.themeWhite') },
    { value: 'dark', label: t('settings.themeDark') },
    { value: 'system', label: t('settings.themeSystem') },
  ]
  return (
    <SettingsPanel title={t('settings.appearance')} description={t('settings.appearanceSubtitle')}>
      <SettingsGroup>
        <SettingsRow title={t('settings.theme')} description={t('settings.themeDescription')}>
          <SettingsSegmented
            label={t('settings.theme')}
            value={state.theme}
            options={themeOptions}
            onChange={(value) => dispatch({ type: 'SET_THEME', payload: value })}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow title={t('settings.fontSize')} description={t('settings.fontSizeDescription')}>
          <SettingsSegmented
            label={t('settings.fontSize')}
            value={state.fontSize}
            options={[
              { value: 'small', label: t('settings.sizeSmall') },
              { value: 'medium', label: t('settings.sizeMedium') },
              { value: 'large', label: t('settings.sizeLarge') },
            ]}
            onChange={(value) => dispatch({ type: 'SET_FONT_SIZE', payload: value })}
          />
        </SettingsRow>
        <SettingsRow title={t('settings.density')} description={t('settings.densityDescription')}>
          <SettingsSegmented
            label={t('settings.density')}
            value={state.density}
            options={[
              { value: 'compact', label: t('settings.densityCompact') },
              { value: 'comfortable', label: t('settings.densityComfortable') },
              { value: 'loose', label: t('settings.densityLoose') },
            ]}
            onChange={(value) => dispatch({ type: 'SET_DENSITY', payload: value })}
          />
        </SettingsRow>
        <SettingsRow title={t('settings.animations')} description={t('settings.animationsDescription')}>
          <SettingsToggle
            checked={Boolean(state.animationsEnabled)}
            label={t('settings.animations')}
            onChange={(value) => dispatch({ type: 'SET_ANIMATIONS', payload: value })}
          />
        </SettingsRow>
        <SettingsRow title={t('settings.inputHistoryNavigation')} description={t('settings.inputHistoryNavigationDescription')}>
          <SettingsToggle
            checked={state.inputHistoryNavigationEnabled !== false}
            label={t('settings.inputHistoryNavigation')}
            onChange={(value) => dispatch({ type: 'SET_INPUT_HISTORY_NAVIGATION', payload: value })}
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPanel>
  )
}

export function SettingsPetPanel({ compact = false, t }) {
  const [visible, setVisible] = useState(readDesktopPetVisible)
  const [preferences, setPreferences] = useState(readDesktopPetPreferences)
  const [message, setMessage] = useState('')

  useEffect(() => {
    let alive = true
    const sync = () => setVisible(readDesktopPetVisible())
    const onCustom = (event) => {
      if (typeof event?.detail?.visible === 'boolean') setVisible(event.detail.visible)
      else sync()
    }
    void hydrateDesktopPetPreferences().then((next) => {
      if (alive && next) setPreferences(next)
    })
    void window.gugoDesktop?.getPetState?.()?.then((petState) => {
      if (!alive || typeof petState?.visible !== 'boolean') return
      writeDesktopPetVisible(petState.visible)
      setVisible(petState.visible)
    })?.catch?.(() => {})
    window.addEventListener('storage', sync)
    window.addEventListener('gugo:desktop-pet-visibility', onCustom)
    const unsubDesktop = window.gugoDesktop?.onPetVisibility?.((next) => {
      const enabled = Boolean(next)
      writeDesktopPetVisible(enabled)
      setVisible(enabled)
    })
    const unsubPrefs = window.gugoDesktop?.onPetPreferences?.((next) => {
      if (alive && next) setPreferences(next)
    })
    return () => {
      alive = false
      window.removeEventListener('storage', sync)
      window.removeEventListener('gugo:desktop-pet-visibility', onCustom)
      unsubDesktop?.()
      unsubPrefs?.()
    }
  }, [])

  const toggleVisible = (next) => {
    const enabled = Boolean(next)
    writeDesktopPetVisible(enabled)
    setVisible(enabled)
    window.dispatchEvent(new CustomEvent('gugo:desktop-pet-visibility', { detail: { visible: enabled } }))
    window.gugoDesktop?.setPetVisible?.(enabled)?.catch?.(() => {})
  }

  const update = (next) => {
    const value = { ...preferences, ...next }
    writeDesktopPetPreferences(value)
    setPreferences(value)
  }

  const selectImage = (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const error = validateDesktopPetImage(file)
    if (error) {
      setMessage(t(`settings.petImageError.${error}`))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      update({ customImage: String(reader.result || '') })
      setMessage(t('settings.petSaved'))
    }
    reader.onerror = () => setMessage(t('settings.petReadFailed'))
    reader.readAsDataURL(file)
  }

  const content = (
    <SettingsGroup title={t('settings.pet')} description={t('settings.petSubtitle')}>
      <SettingsRow title={t('settings.petVisible')} description={t('settings.petVisibleHint')}>
        <SettingsToggle
          checked={visible}
          label={t('settings.petVisible')}
          onChange={toggleVisible}
        />
      </SettingsRow>
      <SettingsRow title={t('settings.petImage')} description={t('settings.petImageHint')}>
        {preferences.customImage ? (
          <img
            src={preferences.customImage}
            alt={t('settings.petPreview')}
            className="h-9 w-9 rounded object-contain"
            style={{ transform: `scale(${Math.min(preferences.scale, 1.2)})` }}
          />
        ) : (
          <span
            role="img"
            aria-label={t('settings.petDefault')}
            title={t('settings.petDefault')}
            className="inline-block shrink-0 rounded bg-no-repeat"
            style={{
              width: 36,
              height: 39,
              backgroundImage: 'url(/pets/boba/spritesheet.webp)',
              backgroundPosition: '0 0',
              backgroundSize: '288px 351px',
              imageRendering: 'pixelated',
            }}
          />
        )}
        <label className="settings-action-button cursor-pointer">
          {t('settings.petChoose')}
          <input type="file" accept="image/png,image/webp,image/gif" className="sr-only" onChange={selectImage} />
        </label>
      </SettingsRow>
      <SettingsRow title={t('settings.petSize')} description={`${Math.round(preferences.scale * 100)}%`}>
        <input
          aria-label={t('settings.petSize')}
          type="range"
          min="0.6"
          max="1.8"
          step="0.1"
          value={preferences.scale}
          onChange={(event) => update({ scale: Number(event.target.value) })}
          className="w-36 accent-accent"
        />
        <button
          type="button"
          onClick={() => {
            update({ customImage: '', scale: 1 })
            setMessage(t('settings.petResetDone'))
          }}
          className="settings-action-button"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {t('settings.petReset')}
        </button>
      </SettingsRow>
      {message ? (
        <div className="px-4 py-2 text-xs text-ink-fade" role="status">{message}</div>
      ) : null}
    </SettingsGroup>
  )

  if (compact) return content
  return <SettingsPanel title={t('settings.pet')} description={t('settings.petSubtitle')}>{content}</SettingsPanel>
}

export function SettingsAgentPresetsPanel({ navigate, t }) {
  return (
    <SettingsPanel title={t('settings.agentPresets')} description={t('settings.agentPresetsDescription')}>
      <SettingsGroup>
        <SettingsRow title={t('settings.agentProfiles')} description={t('settings.agentProfilesDescription')}>
          <button type="button" onClick={() => navigate('/agents')} className="settings-action-button">
            <Users className="h-3.5 w-3.5" />
            {t('settings.manageAgents')}
          </button>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPanel>
  )
}

export function SettingsIntegrationsPanel({ navigate, t }) {
  return (
    <SettingsPanel title={t('settings.integrations')} description={t('settings.integrationsSubtitle')}>
      <SettingsGroup>
        <SettingsRow title={t('access.manageInAccess')} description={t('access.manageHint')}>
          <button type="button" onClick={() => navigate('/access')} className="settings-action-button">
            {t('access.manageInAccess')}
          </button>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title={t('settings.visionAssist')} description={t('integrations.visionAssistHint')}>
        <div className="p-3"><IntegrationsPanel kind="vision_assist" t={t} /></div>
      </SettingsGroup>
    </SettingsPanel>
  )
}
