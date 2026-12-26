import { useCallback, useEffect, useRef, useState } from 'react'
import { getDesktopBrowserHost } from '../lib/desktopBrowserClient.js'
import { isLocalWorkbenchPath, resolveBrowserInput } from '../lib/browserUrlPolicy.js'
import { clearBrowserRecent, readBrowserRecent, rememberBrowserRecent } from '../lib/workbenchBrowserRecent.js'

const EMPTY_STATUS = Object.freeze({
  canGoBack: false,
  canGoForward: false,
  loading: false,
  title: '',
})

// The desktop bridge intentionally has one native browser. Keep it across tab
// switches and conversation navigation of the same owner, but drop its page
// and history at an account/backend boundary rather than exposing that state.
let browserOwner = null

function browserStorage() {
  try { return window.localStorage } catch { return null }
}

/** Fired by the preview server bar when a dev server becomes ready. */
export const BROWSER_OPEN_EVENT = 'workbench-browser:open'

/**
 * Drives whichever browser backend this build has.
 *
 * With a desktop host the panel reports its docking rectangle and the native
 * Chromium view is positioned over that area, so the page being browsed is never
 * inside the app's own document. Without one the same URL renders in a sandboxed
 * iframe — visibly worse, because sites are allowed to refuse, so the panel says
 * which backend is in use instead of leaving the reader to guess why a page is
 * blank.
 */
export default function useEmbeddedBrowser({ containerRef, active = true, ownerScope } = {}) {
  // The capability probe reads a global, so it is resolved once for the mount
  // rather than on every render.
  const [host] = useState(getDesktopBrowserHost)
  const [claimedScope, setClaimedScope] = useState(() => browserOwner === ownerScope ? ownerScope : null)
  const scopeReady = !host || ownerScope === undefined || (Boolean(ownerScope) && claimedScope === ownerScope)
  useEffect(() => {
    if (!host || ownerScope === undefined || !active) return undefined
    if (!ownerScope) { void host.hide?.(); return undefined }
    let cancelled = false
    const claim = async () => {
      if (browserOwner && browserOwner !== ownerScope) {
        await host.hide?.()
        if (typeof host.destroy !== 'function') return
        const result = await host.destroy()
        if (result?.ok === false) return
      }
      if (cancelled) return
      browserOwner = ownerScope
      setClaimedScope(ownerScope)
    }
    void claim().catch(() => {})
    return () => { cancelled = true }
  }, [active, host, ownerScope])

  const [input, setInput] = useState('')
  const editing = useRef(false)
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState(EMPTY_STATUS)
  const [reloadKey, setReloadKey] = useState(0)
  const [recentState, setRecentState] = useState(() => ({ scope: ownerScope, urls: readBrowserRecent(browserStorage(), ownerScope) }))
  // Never expose the preceding owner's suggestions even for a single render.
  const recent = recentState.scope === ownerScope ? recentState.urls : readBrowserRecent(browserStorage(), ownerScope)

  const clearRecent = useCallback(() => {
    clearBrowserRecent(browserStorage(), ownerScope)
    setRecentState({ scope: ownerScope, urls: [] })
  }, [ownerScope])

  const applyStatus = useCallback((next) => {
    if (!next || typeof next !== 'object') return
    setStatus({
      canGoBack: next.canGoBack === true,
      canGoForward: next.canGoForward === true,
      loading: next.loading === true,
      title: String(next.title || ''),
    })
    // The page can navigate itself (a link, a redirect). The address bar has to
    // follow the real location, not the last thing that was typed into it.
    if (typeof next.url === 'string' && next.url) {
      setUrl((current) => (current === next.url ? current : next.url))
      if (!editing.current) setInput(next.url)
    }
  }, [])

  useEffect(() => {
    if (!host?.onUpdated || !scopeReady) return undefined
    const unsubscribe = host.onUpdated(next => {
      if (ownerScope === undefined || browserOwner === ownerScope) applyStatus(next)
    })
    return () => { unsubscribe?.() }
  }, [applyStatus, host, ownerScope, scopeReady])

  // The view outlives this panel: switching tabs hides it rather than unloading
  // the page. A remounted panel therefore starts empty while a page is still
  // loaded, so it asks the main process what is really there before showing
  // anything, instead of presenting a blank address bar over a live view.
  useEffect(() => {
    if (!host?.state || !scopeReady) return undefined
    let cancelled = false
    void host.state().then((result) => {
      if (cancelled || (ownerScope !== undefined && browserOwner !== ownerScope)) return
      applyStatus(result?.state)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [applyStatus, host, ownerScope, scopeReady])

  // Dock the native view onto the panel. It is shown exactly while its container
  // has real area and its view is the active one, so switching tabs hides the
  // view without tearing it down — the session and scroll position survive.
  useEffect(() => {
    if (!host?.setBounds) return undefined
    const element = containerRef?.current
    if (!element) return undefined
    let frame = 0
    const sync = () => {
      const rect = element.getBoundingClientRect()
      // A narrow/full-view workbench is itself a dialog. Hide the native
      // browser only for other modal layers, not the dialog owning this view.
      const outsideModal = Array.from(document.querySelectorAll('.modal-overlay')).some(layer => !layer.contains(element))
      const usable = active && scopeReady && url && rect.width >= 1 && rect.height >= 1 && !outsideModal
      if (!usable) {
        host.setBounds(null)
        return
      }
      host.setBounds({
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
    }
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; sync() })
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    observer?.observe(element)
    // The native view is above DOM z-index, so leave space for modal readers.
    const layers = typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null
    layers?.observe(document.body, { childList: true })
    window.addEventListener('resize', schedule)
    schedule()
    return () => {
      observer?.disconnect()
      layers?.disconnect()
      window.removeEventListener('resize', schedule)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [active, containerRef, host, scopeReady, url])

  useEffect(() => () => { host?.hide?.() }, [host])

  const navigate = useCallback((rawValue) => {
    if (!scopeReady) return false
    const resolved = resolveBrowserInput(rawValue)
    if (resolved.kind === 'empty') return false
    if (!resolved.url) {
      setError(resolved.kind === 'refused' && isLocalWorkbenchPath(rawValue) ? 'local' : 'invalid')
      return false
    }
    const nextUrl = resolved.url
    setError('')
    editing.current = false
    setInput(nextUrl)
    setUrl(nextUrl)
    setRecentState({ scope: ownerScope, urls: rememberBrowserRecent(browserStorage(), ownerScope, nextUrl) })
    host?.navigate?.(nextUrl)
    return true
  }, [host, ownerScope, scopeReady])

  // A dev server that just became ready is opened here — unless the reader is
  // already looking at a page, which is theirs and is not replaced.
  useEffect(() => {
    const onOpen = (event) => {
      const target = String(event?.detail?.url || '')
      if (!target || (url && !event?.detail?.force)) return
      navigate(target)
    }
    window.addEventListener(BROWSER_OPEN_EVENT, onOpen)
    return () => window.removeEventListener(BROWSER_OPEN_EVENT, onOpen)
  }, [navigate, url])

  const submit = useCallback((event) => {
    event?.preventDefault?.()
    navigate(input)
  }, [input, navigate])

  const goBack = useCallback(() => { host?.back?.() }, [host])
  const goForward = useCallback(() => { host?.forward?.() }, [host])
  const reload = useCallback(() => {
    if (host?.reload) host.reload()
    // Without a host the iframe is remounted, which is the only way to reload it.
    else setReloadKey((value) => value + 1)
  }, [host])
  const stop = useCallback(() => { host?.stop?.() }, [host])

  return {
    backend: host ? 'host' : 'frame',
    scopeReady,
    error,
    goBack,
    goForward,
    input,
    navigate,
    recent,
    clearRecent,
    reload,
    reloadKey,
    setInput: value => { editing.current = true; setInput(value) },
    restoreInput: () => { editing.current = false; setError(''); setInput(url) },
    status,
    stop,
    submit,
    url,
  }
}
