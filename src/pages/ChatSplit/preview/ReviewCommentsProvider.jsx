import { useMemo, useRef, useState } from 'react'
import { chatSendScope } from '../chatSendScope.js'
import { useT } from '../../../i18n/I18nProvider.jsx'
import { formatComments, ReviewComments } from './reviewComments.js'

const EMPTY = []

export default function ReviewCommentsProvider({ state, workspace, children }) {
  const scope = JSON.stringify([chatSendScope(state), workspace])
  const [drafts, setDrafts] = useState(() => new Map())
  const items = drafts.get(scope) || EMPTY
  const { t } = useT()
  const text = useMemo(() => formatComments(items, t), [items, t])
  const sequence = useRef(0)

  const update = transform => setDrafts(current => {
    const next = new Map(current)
    const entries = transform(current.get(scope) || EMPTY)
    if (entries.length) next.set(scope, entries)
    else next.delete(scope)
    return next
  })

  const save = comment => {
    if (comment.id) {
      update(entries => entries.map(item => item.id === comment.id ? comment : item))
    } else {
      const entry = { ...comment, id: ++sequence.current }
      update(entries => [...entries, entry])
    }
  }
  const remove = id => update(entries => entries.filter(item => item.id !== id))

  // ACKs can arrive after a session switch or an edit. Object identity
  // distinguishes the submitted revision from another edit of the same pin.
  const accept = receipt => setDrafts(current => {
    const submitted = new Set(items)
    const remaining = (current.get(scope) || EMPTY).filter(item => !submitted.has(item))
    const next = new Map(current)
    next.delete(scope)
    if (remaining.length) {
      const destination = !state.activeSessionId && receipt?.sessionId
        ? JSON.stringify([chatSendScope({ ...state, activeSessionId: receipt.sessionId }), workspace])
        : scope
      next.set(destination, [...(next.get(destination) || EMPTY), ...remaining])
    }
    return next
  })

  return (
    <ReviewComments.Provider value={{ scope, items, text, save, remove, accept }}>
      {children}
    </ReviewComments.Provider>
  )
}
