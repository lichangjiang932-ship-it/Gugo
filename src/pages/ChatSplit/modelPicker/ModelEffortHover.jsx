import { Zap } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import PopoverPortal from '../../../components/ui/PopoverPortal.jsx'
import { useT } from '../../../i18n/I18nProvider.jsx'
import './modelEffort.css'

const chinese = {
  none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高',
  max: '最高', ultra: '超高', persistent: '持续',
}

export function EffortControl({ picker, model, children, onDragChange }) {
  const drag = useRef(null)
  const { lang } = useT()
  const zh = lang.startsWith('zh')
  const { levels = [], value, save, error } = picker
  const [preview, setPreview] = useState(null)
  const [pending, setPending] = useState(null)
  const stops = levels.filter(level => level !== 'persistent')
  const fixed = levels.length <= 1
  const selected = pending?.level ?? value
  const current = preview ?? (levels.includes(selected) ? selected : levels[0])
  const persistent = current === 'persistent'
  const label = zh && Object.hasOwn(chinese, current) ? chinese[current] : current
  let title = label
  if (levels.length === 1) title += zh ? '（固定）' : ' (fixed)'
  else if (!levels.length) {
    if (error) title = zh ? '思考强度加载失败' : 'Could not load thinking effort'
    else if (picker.levels) title = zh ? '未提供可调档位' : 'No adjustable levels'
    else title = zh ? '正在读取思考强度…' : 'Loading thinking effort…'
  }
  const last = stops.length - 1
  const index = persistent ? last : stops.indexOf(current)
  const ticks = useRef(null)

  async function commit(level) {
    setPreview(null)
    if (fixed || !level || level === selected) return
    const request = { level }
    setPending(request)
    try {
      await save(level)
    } finally {
      setPending(latest => latest === request ? null : latest)
    }
  }

  function pointerLevel(event) {
    const rect = ticks.current.getBoundingClientRect()
    if (!rect.width) return stops[event.currentTarget.valueAsNumber]
    const position = Math.round((event.clientX - rect.left) / rect.width * last)
    return stops[Math.max(0, Math.min(last, position))]
  }

  function finish(event, cancel = false) {
    if (drag.current !== event.pointerId) return
    drag.current = null
    if (cancel) setPreview(null)
    else commit(pointerLevel(event))
    onDragChange?.(false)
  }

  return (
    <div className="model-effort" role="group" aria-label={model + ' · ' + title} tabIndex={-1}>
      <Zap className="absolute left-3 top-3 h-4 w-4 text-ink-fade" aria-hidden="true" />
      <strong aria-live="polite">{title}</strong>
      {children ?? <div className="model-effort-name">{model}</div>}
      <div className="model-effort-controls">
        {!levels.length && (
          <input type="range" disabled value={0} aria-label={title} className="w-full opacity-50" />
        )}
        {stops.length > 0 && (
          <div className="model-effort-track" data-fixed={fixed}
            style={{ '--progress': (last ? index / last * 100 : 100) + '%' }}>
            <div ref={ticks} className="model-effort-ticks" aria-hidden="true">
              {stops.map(level => <i key={level} />)}
            </div>
            <input type="range" min={0} max={last} step={1} value={index} disabled={fixed}
              aria-label={zh ? '思考强度' : 'Thinking effort'} aria-valuetext={title}
              onPointerDown={event => {
                if (fixed || event.button !== 0 || drag.current !== null) return
                event.preventDefault()
                drag.current = event.pointerId
                onDragChange?.(true)
                event.currentTarget.focus({ preventScroll: true })
                event.currentTarget.setPointerCapture?.(event.pointerId)
                setPreview(pointerLevel(event))
              }}
              onPointerMove={event => {
                if (drag.current === event.pointerId) setPreview(pointerLevel(event))
              }}
              onPointerUp={event => finish(event)}
              onPointerCancel={event => finish(event, true)}
              onLostPointerCapture={event => finish(event, true)}
              onInput={event => {
                const level = stops[event.currentTarget.valueAsNumber]
                if (drag.current === null) commit(level)
                else setPreview(level)
              }}
              onKeyDown={event => {
                if (persistent && ['End', 'ArrowRight', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
                  event.preventDefault()
                  commit(stops[last])
                }
              }}
            />
          </div>
        )}
        {levels.includes('persistent') && (
          <button type="button" className="model-effort-persistent" disabled={fixed}
            aria-label={zh ? '持续思考 (persistent)' : 'Persistent thinking'} aria-pressed={persistent}
            onClick={() => commit('persistent')}>∞</button>
        )}
      </div>
      {error && <div role="alert" className="mt-1 text-xs text-danger">
        {error} <button type="button" className="underline" onClick={() => picker.load()}>{zh ? '重试' : 'Retry'}</button>
      </div>}
    </div>
  )
}

export default function ModelEffortHover({ pickerRef, anchorRef, picker, model, children }) {
  const [openScope, setOpenScope] = useState(null)
  const timer = useRef(null)
  const panel = useRef(null)
  const dragging = useRef(false)
  const keyboard = useRef(false)
  const hovered = useRef(false)
  const scope = picker?.scope
  const visible = Boolean(scope && openScope === scope && picker.levels?.length)
  const close = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = null
    dragging.current = false
    keyboard.current = false
    setOpenScope(null)
  }, [])

  useEffect(() => () => {
    clearTimeout(timer.current)
    timer.current = null
    dragging.current = false
    keyboard.current = false
  }, [scope])
  if (openScope && openScope !== scope) setOpenScope(null)

  function focusControl() {
    const control = panel.current?.querySelector('input:enabled, button:enabled')
    const target = control ?? panel.current?.querySelector('.model-effort')
    target?.focus({ preventScroll: true })
  }

  useEffect(() => {
    if (!visible) return
    if (keyboard.current) focusControl()
    function escape(event) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (panel.current?.contains(document.activeElement)) anchorRef.current?.focus()
      close()
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [visible, anchorRef, close])

  function show(byKeyboard = false) {
    clearTimeout(timer.current)
    if (!picker) return
    if (byKeyboard) keyboard.current = true
    if (visible) {
      if (byKeyboard) focusControl()
      return
    }
    timer.current = setTimeout(async () => {
      const request = timer.current
      await picker.load()
      if (request === timer.current) setOpenScope(scope)
    }, byKeyboard ? 0 : 160)
  }

  function scheduleClose() {
    if (hovered.current || dragging.current || keyboard.current) return
    clearTimeout(timer.current)
    timer.current = setTimeout(close, 220)
  }

  return (
    <div ref={pickerRef} className="relative flex min-w-0 max-w-full flex-col-reverse items-end gap-1"
      onMouseEnter={() => { hovered.current = true; show() }}
      onPointerDownCapture={() => { keyboard.current = false }}
      onMouseLeave={() => { hovered.current = false; scheduleClose() }}
      onBlur={event => {
        if (panel.current?.contains(event.relatedTarget) || event.relatedTarget === anchorRef.current) return
        if (keyboard.current || panel.current?.contains(event.target)) close()
      }}
      onKeyDown={event => {
        if (picker && event.target === anchorRef.current && event.key === 'ArrowRight') {
          event.preventDefault()
          show(true)
        } else if (event.key !== 'Escape' && panel.current?.contains(event.target)) {
          clearTimeout(timer.current)
          keyboard.current = true
        }
      }}>
      {children}
      {visible && (
        <PopoverPortal ref={panel} anchorRef={anchorRef} width={254} onDismiss={close}>
          <EffortControl picker={picker} model={model} onDragChange={active => {
            dragging.current = active
            if (!active) scheduleClose()
          }} />
        </PopoverPortal>
      )}
    </div>
  )
}
