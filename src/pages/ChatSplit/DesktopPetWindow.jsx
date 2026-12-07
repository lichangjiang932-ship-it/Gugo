import { useCallback, useEffect, useRef, useState } from 'react'
import { hydrateDesktopPetPreferences, readDesktopPetPreferences, writeDesktopPetPreferences } from '../../lib/desktopPetPreferences.js'
import { useT } from '../../i18n/I18nProvider.jsx'
import { resolveDesktopPetLayout } from '../../../shared/desktopPetLayout.js'

const DEFAULT_SPRITE = '/pets/boba/spritesheet.webp'
const STATUS_ROW = { idle: 0, thinking: 7, tool: 6, approval: 6, paused: 3, completed: 4, failed: 5 }
const SPRITE_FRAMES = 8
const SPRITE_ROWS = 9
// Exact populated frame count per row in public/pets/boba/spritesheet.webp (avoids blank trailing cells).
const SPRITE_ROW_FRAMES = [6, 8, 8, 4, 5, 8, 6, 6, 6]
const FRAME_INTERVAL_MS = 110
const DRAG_THRESHOLD = 5
const INTERACTION_ROWS = [3, 8, 2]
const INTERACTION_DURATION_MS = 1_100

function sendDrag(phase) {
  window.gugoDesktop?.dragPetWindow?.({ phase })
}

function captureActivePointer(drag) {
  if (!drag || typeof drag.target?.setPointerCapture !== 'function') return false
  try {
    drag.target.setPointerCapture(drag.pointerId)
    drag.captured = typeof drag.target.hasPointerCapture !== 'function'
      || drag.target.hasPointerCapture(drag.pointerId)
  } catch {
    drag.captured = false
  }
  return drag.captured
}

export default function DesktopPetWindow() {
  const { t } = useT()
  const [state, setState] = useState({ visible: true, status: { kind: 'idle', tool: '' } })
  const [preferences, setPreferences] = useState(readDesktopPetPreferences)
  const [reactionRow, setReactionRow] = useState(null)
  const spriteRef = useRef(null)
  const dragRef = useRef(null)
  const suppressClickRef = useRef(false)
  const reactionIndexRef = useRef(0)
  const reactionTimerRef = useRef(null)
  const kind = state.status?.kind || 'idle'
  const activeRow = reactionRow ?? (STATUS_ROW[kind] || 0)
  const layout = resolveDesktopPetLayout({
    customImage: Boolean(preferences.customImage),
    scale: preferences.scale,
  })

  useEffect(() => {
    const receiveState = (next) => setState((current) => {
      const visible = next?.visible !== false
      const nextKind = next?.status?.kind || 'idle'
      const tool = nextKind === 'tool' ? String(next?.status?.tool || '') : ''
      if (current.visible === visible && current.status.kind === nextKind && current.status.tool === tool) return current
      return { visible, status: { kind: nextKind, tool } }
    })
    const initial = window.gugoDesktop?.getPetState?.()
    initial?.then(receiveState).catch(() => {})
    return window.gugoDesktop?.onPetState?.(receiveState)
  }, [])

  useEffect(() => {
    let alive = true
    const apply = (next) => {
      if (!alive || !next) return
      setPreferences((current) => (
        current.customImage === next.customImage && current.scale === next.scale ? current : next
      ))
    }
    const refresh = () => apply(readDesktopPetPreferences())
    void hydrateDesktopPetPreferences().then(apply)
    window.addEventListener('storage', refresh)
    window.addEventListener('gugo:desktop-pet-preferences', refresh)
    const unsubDesktop = window.gugoDesktop?.onPetPreferences?.((next) => {
      writeDesktopPetPreferences(next, { syncDesktop: false })
      apply(next)
    })
    return () => {
      alive = false
      window.removeEventListener('storage', refresh)
      window.removeEventListener('gugo:desktop-pet-preferences', refresh)
      unsubDesktop?.()
    }
  }, [])

  useEffect(() => {
    const resize = window.gugoDesktop?.resizePetWindow?.({
      customImage: Boolean(preferences.customImage),
      scale: preferences.scale,
    })
    resize?.catch(() => {})
  }, [preferences.customImage, preferences.scale])

  useEffect(() => () => window.clearTimeout(reactionTimerRef.current), [])

  useEffect(() => {
    const sprite = spriteRef.current
    if (!sprite || preferences.customImage) return undefined
    const rowFrames = SPRITE_ROW_FRAMES[activeRow] || SPRITE_FRAMES
    let frame = 0
    const drawFrame = () => {
      sprite.style.backgroundPositionX = `-${frame * layout.contentWidth}px`
    }
    drawFrame()
    if (!state.visible || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return undefined
    let timer = null
    const startTimer = () => {
      if (timer || document.visibilityState === 'hidden') return
      timer = window.setInterval(() => {
        frame = (frame + 1) % rowFrames
        drawFrame()
      }, FRAME_INTERVAL_MS)
    }
    const stopTimer = () => {
      if (!timer) return
      window.clearInterval(timer)
      timer = null
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stopTimer()
      else startTimer()
    }
    startTimer()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      stopTimer()
    }
  }, [activeRow, layout.contentWidth, preferences.customImage, state.visible])

  const playInteraction = () => {
    window.clearTimeout(reactionTimerRef.current)
    const row = INTERACTION_ROWS[reactionIndexRef.current % INTERACTION_ROWS.length]
    reactionIndexRef.current += 1
    setReactionRow(row)
    reactionTimerRef.current = window.setTimeout(() => setReactionRow(null), INTERACTION_DURATION_MS)
  }

  const finishActiveDrag = useCallback((event, { cancelled = false, releaseCapture = true } = {}) => {
    const drag = dragRef.current
    if (!drag) return false
    const pointerId = Number(event?.pointerId)
    if (Number.isFinite(pointerId) && pointerId !== drag.pointerId) return false

    // Clear first: releasePointerCapture may synchronously emit lostpointercapture.
    dragRef.current = null
    if (releaseCapture && drag.captured) {
      try {
        const stillCaptured = typeof drag.target?.hasPointerCapture !== 'function'
          || drag.target.hasPointerCapture(drag.pointerId)
        if (stillCaptured) drag.target?.releasePointerCapture?.(drag.pointerId)
      } catch { /* the capture was already released by Chromium */ }
    }
    suppressClickRef.current = !cancelled && drag.moved
    sendDrag('end')
    return true
  }, [])

  useEffect(() => {
    const finishPointer = (event) => finishActiveDrag(event, { cancelled: event.type !== 'pointerup' })
    const finishMouse = (event) => finishActiveDrag(event, { cancelled: false })
    const cancel = () => finishActiveDrag(null, { cancelled: true })
    const cancelWhenHidden = () => {
      if (document.visibilityState !== 'visible') cancel()
    }
    const cancelPendingLeave = () => {
      if (dragRef.current && !dragRef.current.moved) cancel()
    }
    const root = document.documentElement
    window.addEventListener('pointerup', finishPointer, true)
    window.addEventListener('pointercancel', finishPointer, true)
    window.addEventListener('mouseup', finishMouse, true)
    window.addEventListener('blur', cancel)
    window.addEventListener('pagehide', cancel)
    root?.addEventListener('mouseleave', cancelPendingLeave)
    document.addEventListener('visibilitychange', cancelWhenHidden)
    const unsubscribeMain = window.gugoDesktop?.onPetDragCancel?.(cancel)
    return () => {
      window.removeEventListener('pointerup', finishPointer, true)
      window.removeEventListener('pointercancel', finishPointer, true)
      window.removeEventListener('mouseup', finishMouse, true)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('pagehide', cancel)
      root?.removeEventListener('mouseleave', cancelPendingLeave)
      document.removeEventListener('visibilitychange', cancelWhenHidden)
      unsubscribeMain?.()
      cancel()
    }
  }, [finishActiveDrag])

  const handlePointerDown = (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    finishActiveDrag(null, { cancelled: true })
    const drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      captured: false,
      target: event.currentTarget,
    }
    dragRef.current = drag
    sendDrag('start', event)
  }

  const handlePointerMove = (event) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (event.pointerType === 'mouse' && Number.isFinite(event.buttons) && (event.buttons & 1) === 0) {
      finishActiveDrag(event, { cancelled: false })
      return
    }
    event.preventDefault()
    // Moving a frameless BrowserWindow can make Chromium drop capture. Re-acquire
    // it on the next event instead of mistaking that transition for mouse-up.
    // client coordinates stay stable while the transparent BrowserWindow is
    // being composited. screen coordinates can shift on mixed-DPI displays and
    // falsely turn a long press into an endless self-propelled drag.
    const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY)
    if (!drag.moved && distance < DRAG_THRESHOLD) return
    if (!drag.moved) {
      drag.moved = true
      // A simple click must never capture the OS pointer. Capture only after
      // the drag threshold has been crossed, then keep it for cross-window
      // motion until pointer-up/blur/cancel releases it.
      captureActivePointer(drag)
    } else if (!drag.captured) {
      captureActivePointer(drag)
    }
    sendDrag('move', event)
  }

  const finishPointer = (event) => {
    finishActiveDrag(event, { cancelled: event.type !== 'pointerup' })
  }

  const handleLostPointerCapture = (event) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    drag.captured = false
    if (event.pointerType === 'mouse' && Number.isFinite(event.buttons) && (event.buttons & 1) === 0) {
      finishActiveDrag(event, { cancelled: false, releaseCapture: false })
    }
  }

  const handleClick = (event) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      event.preventDefault()
      return
    }
    playInteraction()
  }

  const handleKeyDown = (event) => {
    if (!['Enter', ' '].includes(event.key)) return
    event.preventDefault()
    playInteraction()
  }

  const handleDoubleClick = (event) => {
    event.preventDefault()
    window.gugoDesktop?.focusMainWindow?.().catch?.(() => {})
  }

  const handleContextMenu = (event) => {
    event.preventDefault()
    finishActiveDrag(null, { cancelled: true })
    window.gugoDesktop?.showPetMenu?.().catch?.(() => {})
  }

  const statusLabel = kind === 'tool'
    ? t('desktopPet.status.tool', { tool: state.status.tool || t('desktopPet.unknownTool') })
    : t(`desktopPet.status.${kind}`)

  return (
    <main
      className="pet-window-root"
      data-status={kind}
      data-reacting={reactionRow == null ? 'false' : 'true'}
      role="button"
      tabIndex={0}
      title={statusLabel}
      aria-label={statusLabel}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPointer}
      onPointerCancel={finishPointer}
      onLostPointerCapture={handleLostPointerCapture}
      onContextMenu={handleContextMenu}
    >
      {preferences.customImage ? (
        <img
          className="pet-window-custom"
          src={preferences.customImage}
          alt=""
          draggable="false"
          aria-hidden="true"
          style={{ width: layout.contentWidth, height: layout.contentHeight }}
        />
      ) : (
        <span
          ref={spriteRef}
          className="pet-window-sprite"
          style={{
            width: layout.contentWidth,
            height: layout.contentHeight,
            backgroundImage: `url(${DEFAULT_SPRITE})`,
            backgroundPositionX: 0,
            backgroundPositionY: `-${activeRow * layout.contentHeight}px`,
            backgroundSize: `${layout.contentWidth * SPRITE_FRAMES}px ${layout.contentHeight * SPRITE_ROWS}px`,
          }}
          aria-hidden="true"
        />
      )}
      {kind !== 'idle' && (
        <span
          className="pet-window-status-dot"
          data-status={kind}
          aria-hidden="true"
        />
      )}
    </main>
  )
}
