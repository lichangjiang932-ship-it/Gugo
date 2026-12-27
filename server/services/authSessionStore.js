export const AUTH_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

export function createAuthSessionStore(getDb) {
  function createSession({ token, userId, now = Date.now(), ttlMs = AUTH_SESSION_TTL_MS }) {
    const db = getDb()
    db.prepare('DELETE FROM sessions WHERE id IS NULL AND title IS NULL AND expires_at < ?').run(now)
    const result = db.prepare(
      `INSERT INTO sessions (token, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(token) DO UPDATE SET expires_at = excluded.expires_at
       WHERE sessions.id IS NULL AND sessions.title IS NULL AND sessions.user_id = excluded.user_id
         AND sessions.mobile_access_key_id IS NULL`
    ).run(token, userId, now + ttlMs, now)
    if (result.changes !== 1) throw new Error('session token already exists')
    return { token, userId, expiresAt: now + ttlMs }
  }

  // Read and mint under the same write lock as key revocation, so a verified
  // key cannot issue a longer-lived token or win a revoke/handshake race.
  function createMobileSession({ token, userId, mobileKeyId, now = Date.now() }) {
    const db = getDb()
    return db.transaction(() => {
      const key = db.prepare(`
        SELECT expires_at FROM mobile_access_keys
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
      `).get(mobileKeyId, userId, now)
      if (!key) return null
      const expiresAt = Math.min(now + AUTH_SESSION_TTL_MS, key.expires_at ?? Infinity)
      if (!Number.isFinite(expiresAt) || expiresAt <= now) return null
      db.prepare('DELETE FROM sessions WHERE id IS NULL AND title IS NULL AND expires_at < ?').run(now)
      db.prepare(`
        INSERT INTO sessions (token, user_id, expires_at, created_at, mobile_access_key_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(token, userId, expiresAt, now, mobileKeyId)
      return { token, userId, expiresAt }
    }).immediate()
  }

  function getSessionByToken(token, now = Date.now()) {
    return getDb().prepare(`
      SELECT sessions.* FROM sessions
      WHERE token = ? AND id IS NULL AND title IS NULL AND expires_at > ?
        AND (mobile_access_key_id IS NULL OR EXISTS (
          SELECT 1 FROM mobile_access_keys AS key
          WHERE key.id = sessions.mobile_access_key_id
            AND key.user_id = sessions.user_id AND key.revoked_at IS NULL
            AND (key.expires_at IS NULL OR key.expires_at > ?)
        ))
    `).get(token, now, now) || null
  }

  function deleteSession(token) {
    getDb().prepare(
      'DELETE FROM sessions WHERE token = ? AND id IS NULL AND title IS NULL'
    ).run(token)
  }

  function deleteExpiredSessions(now = Date.now()) {
    getDb().prepare(
      'DELETE FROM sessions WHERE id IS NULL AND title IS NULL AND expires_at < ?'
    ).run(now)
  }

  return {
    createSession,
    createMobileSession,
    deleteExpiredSessions,
    deleteSession,
    getSessionByToken,
  }
}
