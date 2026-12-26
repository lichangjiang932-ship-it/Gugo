import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { evaluateInDesktopPreview } from '../../../lib/desktopBrowserClient.js'
import { useReviewComments } from '../preview/reviewComments.js'
import { cancelPreviewElementPick, describePickedElement, pickPreviewElement, previewPickerTheme } from '../../../lib/previewElementPicker.js'
import { usePreviewPageStatus } from '../../../lib/previewPageStore.js'

export default function usePreviewElementPicker({ activeTab, sessionId, ownerScope, workspacePath, t, toast }) {
  const { url, backend } = usePreviewPageStatus()
  const scope = JSON.stringify([activeTab, sessionId, ownerScope, workspacePath, backend, url])
  const [state, setState] = useState(null)
  const draft = state?.scope === scope ? state : {}
  const hosted = backend === 'host'
  const review = useReviewComments()
  const viewport = useMemo(() => Symbol(scope), [scope])
  const entries = review?.items
  const markers = JSON.stringify(entries?.flatMap((item, index) => {
    const anchor = item.target?.anchor
    if (item.target?.viewport !== viewport || !Number.isFinite(anchor?.x) || !Number.isFinite(anchor?.y)) return []
    return [{ x: anchor.x, y: anchor.y, number: index + 1 }]
  }) || [])
  const latest = useRef(null)

  if (state && state.scope !== scope) setState(null)

  const updateDraft = (patch, request) => {
    setState(current => {
      if (current && current.scope !== scope) return current
      if (request && current?.request !== request) return current
      return patch === null ? null : { ...current, ...patch, scope }
    })
  }

  const pick = () => updateDraft({ open: true, picking: true })
  const toggle = () => {
    if (draft.open) updateDraft({ open: false, picking: false })
    else if (draft.target) updateDraft({ open: true })
    else pick()
  }

  const finishPick = outcome => {
    const picked = outcome?.picked
    const item = entries?.[picked?.marker - 1]
    if (item && item.target?.viewport === viewport) {
      updateDraft({ editId: item.id, note: item.note, target: item.target, picking: false })
      return
    }
    const box = picked?.region
    const label = box
      ? t('chatPreview.viewport') + ' (' + box.left + ', ' + box.top + ') – (' + (box.left + box.width) + ', ' + (box.top + box.height) + ') px'
      : describePickedElement(picked)
    if (label) {
      const target = { label, viewport, anchor: picked.anchor, title: box ? t('chatPreview.regionTitle') : label }
      updateDraft({ target, picking: false, failed: false })
    } else {
      updateDraft({ open: Boolean(draft.target), picking: false })
      if (outcome?.reason !== 'cancelled') {
        toast?.error?.(t(outcome?.reason === 'timeout' ? 'workbench.previewPickTimeout' : 'workbench.previewPickFailed'))
      }
    }
  }

  useLayoutEffect(() => { latest.current = finishPick })
  const continuous = Boolean(review)
  useEffect(() => {
    if (!hosted || !draft.picking) return
    const controller = new AbortController()
    let settled = false
    // The native view sits above React. Only pass coordinates and numbers.
    void pickPreviewElement({
      evaluate: evaluateInDesktopPreview,
      theme: { ...previewPickerTheme(), markers: JSON.parse(markers) },
      timeoutMs: continuous ? 0 : undefined,
      signal: controller.signal,
    }).catch(() => null).then(outcome => {
      settled = true
      if (!controller.signal.aborted) latest.current(outcome)
    })
    return () => {
      controller.abort()
      if (!settled) void cancelPreviewElementPick({ evaluate: evaluateInDesktopPreview })
    }
  }, [scope, hosted, draft.picking, markers, continuous])

  let page = ''
  if (url) {
    try {
      const address = new URL(url)
      page = address.origin + address.pathname
    } catch {
      page = t('workbench.browser')
    }
  }
  return {
    toggle,
    picking: draft.open,
    annotation: draft.open && page && !(hosted && draft.picking)
      ? { draft, updateDraft, page, hosted, onRepick: pick }
      : null,
  }
}
