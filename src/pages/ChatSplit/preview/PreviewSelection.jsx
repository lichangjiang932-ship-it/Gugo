import { useRef, useState } from 'react'
import { describeElement } from '../../../lib/previewInAppFacts.js'
import { describePickedElement } from '../../../lib/previewElementPicker.js'

function point(rect, x, y) {
  return {
    x: Math.max(0, Math.min(x - rect.left, rect.width)),
    y: Math.max(0, Math.min(y - rect.top, rect.height)),
  }
}

function rectangle(a, b, rect) {
  return {
    left: Math.min(a.x, b.x) / rect.width * 100,
    top: Math.min(a.y, b.y) / rect.height * 100,
    width: Math.abs(a.x - b.x) / rect.width * 100,
    height: Math.abs(a.y - b.y) / rect.height * 100,
  }
}

// SourceView renders one text node. A DOM range respects wrapping and scroll
// offsets without splitting large files into thousands of React elements.
function sourceLineAt(layer, node, event, rect) {
  const doc = layer.ownerDocument
  const text = node.firstChild
  if (text?.nodeType !== 3) return null
  const previous = layer.style.pointerEvents
  let offset
  try {
    layer.style.pointerEvents = 'none'
    const caret = doc.caretPositionFromPoint?.(event.clientX, event.clientY)
    if (caret?.offsetNode === text) offset = caret.offset
    else {
      const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY)
      if (range?.startContainer === text) offset = range.startOffset
    }
  } finally {
    layer.style.pointerEvents = previous
  }
  if (offset == null) return null
  const start = offset ? text.data.lastIndexOf('\n', offset - 1) + 1 : 0
  const end = text.data.indexOf('\n', offset)
  const range = doc.createRange()
  range.setStart(text, start)
  range.setEnd(text, end < 0 ? text.length : end)
  const bounds = range.getBoundingClientRect()
  if (event.clientY < bounds.top - 4 || event.clientY > bounds.bottom + 4) return null
  const box = rectangle(point(rect, rect.left + 4, bounds.top - 2),
    point(rect, rect.right - 4, bounds.bottom + 2), rect)
  return { node, box, start, line: range.toString().trim().slice(0, 120) }
}

function elementAt(event, rect) {
  const layer = event.currentTarget
  const root = layer.parentElement
  const elements = layer.ownerDocument.elementsFromPoint?.(event.clientX, event.clientY)
  const node = elements?.find(item => root.contains(item) && item !== root && !layer.contains(item))
  if (!node || node.closest('iframe, object, embed, [data-testid="preview-annotation-bar"]')) return null
  if (node.matches('pre.workbench-source-reader')) return sourceLineAt(layer, node, event, rect)
  const bounds = node.getBoundingClientRect()
  const box = rectangle(point(rect, bounds.left, bounds.top), point(rect, bounds.right, bounds.bottom), rect)
  if (!box.width || !box.height || (box.width >= 99 && box.height >= 99)) return null
  return { node, box }
}

function describeRegion(root, rect, box, t) {
  const title = t('chatPreview.regionTitle')
  const image = root.querySelector('img.object-contain')
  const bounds = image?.getBoundingClientRect()
  if (bounds?.width && bounds.height && image.naturalWidth && image.naturalHeight) {
    const x = value => Math.round((rect.left + value * rect.width / 100 - bounds.left) * image.naturalWidth / bounds.width)
    const y = value => Math.round((rect.top + value * rect.height / 100 - bounds.top) * image.naturalHeight / bounds.height)
    const left = Math.max(0, x(box.left))
    const top = Math.max(0, y(box.top))
    const right = Math.min(image.naturalWidth, x(box.left + box.width))
    const bottom = Math.min(image.naturalHeight, y(box.top + box.height))
    if (right > left && bottom > top) {
      return {
        title: title + ' · ' + (right - left) + ' × ' + (bottom - top) + ' px',
        label: t('chatPreview.imagePixels') + ' (' + left + ', ' + top + ') – (' + right + ', ' + bottom + ')',
      }
    }
  }
  const percent = n => Number(n.toFixed(1)) + '%'
  const label = t('chatPreview.viewport') + ' (' + percent(box.left) + ', ' + percent(box.top) +
    ') – (' + percent(box.left + box.width) + ', ' + percent(box.top + box.height) + ')'
  return { title, label }
}

export default function PreviewSelection({ picking, selectedBox, onSelect, onDrag, t }) {
  const start = useRef(null)
  const [hover, setHover] = useState(null)
  const box = picking ? hover : selectedBox
  const reset = () => {
    start.current = null
    setHover(null)
    onDrag(false)
  }
  const begin = event => {
    if (!picking || event.button !== 0 || start.current) return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    start.current = { ...point(rect, event.clientX, event.clientY), id: event.pointerId }
  }
  const track = (event, finish = false) => {
    if (!picking) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return reset()
    const origin = start.current
    if (!origin) {
      if (!finish) setHover(elementAt(event, rect)?.box || null)
      return
    }
    if (origin.id !== event.pointerId) return
    const end = point(rect, event.clientX, event.clientY)
    const dragged = Math.max(Math.abs(end.x - origin.x), Math.abs(end.y - origin.y)) >= 5
    const hit = dragged ? null : elementAt(event, rect)
    const selection = dragged ? rectangle(origin, end, rect) : hit?.box
    if (!finish) {
      onDrag(dragged)
      setHover(selection)
      return
    }
    reset()
    if (!selection?.width || !selection.height) return
    if (hit?.start != null) {
      const lineNumber = hit.node.textContent.slice(0, hit.start).split('\n').length
      const label = 'L' + lineNumber + (hit.line ? ' · ' + hit.line : '')
      onSelect({ box: selection, label })
    } else if (hit) {
      const element = describeElement(hit.node, hit.node.ownerDocument)
      onSelect({ box: selection, title: element.text || element.tag, label: describePickedElement(element) })
    } else {
      onSelect({ box: selection, ...describeRegion(event.currentTarget.parentElement, rect, selection, t) })
    }
  }

  return (
    <div
      data-testid="preview-selection"
      aria-hidden="true"
      className={`absolute inset-0 z-30 touch-none select-none ${picking ? 'cursor-crosshair' : ''}`}
      onPointerDown={begin}
      onPointerMove={event => track(event)}
      onPointerUp={event => track(event, true)}
      onPointerLeave={() => { if (!start.current) setHover(null) }}
      onPointerCancel={reset}
      onLostPointerCapture={reset}
    >
      {box && (
        <div
          data-testid="preview-selection-box"
          className="pointer-events-none absolute rounded-[4px] border-2 border-focus bg-focus/10 ring-1 ring-white/70"
          style={{ left: box.left + '%', top: box.top + '%', width: box.width + '%', height: box.height + '%' }}
        />
      )}
    </div>
  )
}
