import { ArrowUpRight, Globe2, Lock, Search } from 'lucide-react'

function GlobeIllustration() {
  return <svg viewBox="0 0 210 116" className="browser-orbit" fill="none" aria-hidden="true">
    <circle cx="105" cy="57" r="54" fill="currentColor" opacity=".045"/>
    <circle cx="105" cy="57" r="45" fill="currentColor" opacity=".09"/>
    <g transform="rotate(-17 105 57)" stroke="currentColor" strokeWidth="1.2">
      <circle cx="105" cy="57" r="37" opacity=".72"/>
      <ellipse cx="105" cy="57" rx="18" ry="37" opacity=".55"/>
      <path d="M68 57h74M105 20v74M73 38q32 12 64 0M73 76q32-12 64 0" opacity=".48"/>
      <ellipse cx="105" cy="57" rx="79" ry="16" strokeDasharray="4 5" opacity=".48"/>
      <path d="M26 57c0 20 109 22 148 8" strokeWidth="1.8" strokeLinecap="round"/>
    </g>
    <circle cx="48" cy="86" r="4" fill="var(--browser-orbit-warm)"/>
    <path d="m147 34 33-14-12 31-6-13z" fill="currentColor"/>
    <path d="m162 38 18-18-12 31z" fill="var(--browser-orbit-mint)"/>
    <path d="M42 25v10m-5-5h10m113 45v8m-4-4h8" stroke="currentColor" opacity=".52" strokeWidth="1.6" strokeLinecap="round"/>
  </svg>
}

export default function BrowserStart({ browser, addressRef, t }) {
  const mac = /mac|iphone|ipad/i.test(globalThis.navigator?.platform || '')
  return <div className="browser-start" data-testid="browser-start">
    <div className="browser-start-inner">
      <GlobeIllustration />
      <h3>{t('workbench.browserEmptyTitle')}</h3>
      <p>{t('workbench.browserStart')}</p>
      <button className="browser-search-launch" type="button" data-testid="browser-start-focus" onClick={() => addressRef.current?.focus()}>
        <Search size={15} aria-hidden="true"/><span>{t('workbench.browserAddressFocus')}</span>
        <kbd>{mac ? '⌘L' : 'Ctrl+L'}</kbd>
      </button>
      {browser.recent.length > 0 && <div className="browser-history" data-testid="embedded-browser-recent">
        <div className="browser-list-head">
          <span>{t('workbench.browserRecent')}</span>
          <button type="button" data-testid="browser-clear-recent" onClick={browser.clearRecent}>{t('workbench.browserClearRecent')}</button>
        </div>
        <ul>{browser.recent.map(entry => {
          const url = new URL(entry)
          const Icon = url.protocol === 'https:' ? Lock : Globe2
          return <li key={entry}>
            <button type="button" className="browser-history-link" onClick={() => browser.navigate(entry)} title={entry}>
              <span><Icon size={14} aria-hidden="true" /></span>
              <span className="truncate">{url.host}{url.pathname !== '/' && <small>{url.pathname}</small>}</span>
              <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </li>
        })}</ul>
      </div>}
    </div>
  </div>
}
