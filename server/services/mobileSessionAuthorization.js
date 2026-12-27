import { getSessionByToken } from '../db.js'

export function isLinkedMobileSessionLive(token, userId) {
  if (!token || !userId) return false
  try {
    const session = getSessionByToken(token)
    return Boolean(session?.mobile_access_key_id && session.user_id === userId)
  } catch {
    // A database failure must never retain a mobile stream's authority.
    return false
  }
}

/** Recheck new mobile sessions on the send path and while otherwise idle.
 * Ordinary web and historical unlinked sessions keep their existing behavior.
 */
export function mobileStreamGuard(request, response, userId, onExpired = null) {
  const token = request.mobileSessionToken
  if (!token) return () => true
  let closed = false
  const stop = () => {
    closed = true
    clearInterval(timer)
  }
  const check = () => {
    if (closed) return false
    if (isLinkedMobileSessionLive(token, userId)) return true
    stop()
    try { onExpired?.() } finally {
      if (!response.writableEnded && !response.destroyed) response.end()
    }
    return false
  }
  const timer = setInterval(check, 1_000)
  timer.unref?.()
  response.on?.('close', stop)
  return check
}
