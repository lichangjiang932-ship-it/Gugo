import { useLayoutEffect, useRef, useState } from 'react'
import { normalizeSessionMutationFailure, sessionMutationFailureKey } from '../../lib/sessionMutationFailure.js'
import { sessionDeleteOwnerScope } from '../../lib/sessionDeleteProtocol.js'

export default function useSessionDelete({ state, dispatch, toast, t }) {
  const scope = sessionDeleteOwnerScope(state)
  const [selection, setSelection] = useState(null)
  const [operations, setOperations] = useState({})
  const [renderedScope, setRenderedScope] = useState(scope)
  const openRef = useRef(null)
  const opsRef = useRef(new Map())

  // Reset the view on an identity change, not on dialog dismissal. A hidden
  // ambiguous operation must still reopen in read-only verification mode.
  if (scope !== renderedScope) {
    setRenderedScope(scope)
    setSelection(null)
    setOperations({})
  }
  useLayoutEffect(() => {
    const activeOperations = opsRef.current
    return () => {
      openRef.current = null
      for (const operation of activeOperations.values()) operation.dismissToast?.()
      activeOperations.clear()
    }
  }, [scope])

  const pendingDelete = selection?.scope === scope ? selection.session : null
  const operation = operations[pendingDelete?.id]
  const activeOperation = operation?.scope === scope ? operation : null
  const publish = (id, next) => {
    if (next) opsRef.current.set(id, next)
    else opsRef.current.delete(id)
    setOperations((current) => {
      if (next) return { ...current, [id]: next }
      const copy = { ...current }
      delete copy[id]
      return copy
    })
  }

  const openDelete = (session) => {
    const next = { scope, session }
    const existing = opsRef.current.get(session.id)
    if (existing?.scope === scope && existing.dismissToast) {
      existing.dismissToast()
      publish(session.id, { ...existing, dismissToast: null })
    }
    openRef.current = next
    setSelection(next)
  }
  const closeDelete = () => {
    openRef.current = null
    setSelection(null)
  }
  const confirmDelete = async () => {
    const session = openRef.current?.scope === scope ? openRef.current.session : null
    if (!session) return
    const previous = opsRef.current.get(session.id)
    if (previous?.pending) return
    const verifyOnly = previous?.failure?.outcome === 'unknown'
    const running = { scope, pending: true, verifyOnly }
    publish(session.id, running)
    let failure = null
    let confirmed = null
    const dialogOpen = () => openRef.current?.scope === scope && openRef.current.session.id === session.id
    try {
      const result = await dispatch({ type: 'DELETE_SESSION', payload: session.id }, {
        verifyDeleteOnly: verifyOnly,
        onFailure: detail => { failure = detail },
        onDeleteConfirmed: kind => { confirmed = kind },
      })
      if (result !== true) throw failure || new Error('Session deletion was not confirmed')
      if (opsRef.current.get(session.id) !== running) return
      publish(session.id, null)
      if (dialogOpen()) closeDelete()
      toast.success(t(confirmed === 'absent' ? 'nav.deleteAbsent' : 'nav.deletedSession', { title: session.title }))
    } catch (error) {
      if (opsRef.current.get(session.id) !== running) return
      const normalized = normalizeSessionMutationFailure(error)
      const toastId = dialogOpen() ? null : toast.error({
        title: t('nav.deleteStatusFor', { title: session.title }),
        body: t(sessionMutationFailureKey(normalized, state.authMode)),
      })
      publish(session.id, { scope, failure: normalized, dismissToast: toastId ? () => toast.removeToast(toastId) : null })
    }
  }

  return { pendingDelete, openDelete, closeDelete, confirmDelete,
    deleteBusy: activeOperation?.pending === true,
    verifyOnly: activeOperation?.verifyOnly === true || activeOperation?.failure?.outcome === 'unknown',
    deleteError: activeOperation?.failure ? t(sessionMutationFailureKey(activeOperation.failure, state.authMode)) : '',
  }
}
