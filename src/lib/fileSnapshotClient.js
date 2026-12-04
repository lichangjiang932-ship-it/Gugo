import { getAuthToken } from './accountClient.js'

function authHeaders(json = false) {
  const token = getAuthToken?.()
  return {
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

async function parseResponse(response) {
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data?.ok === false) {
    const error = new Error(data?.error?.message || data?.error || `HTTP ${response.status}`)
    error.status = response.status
    error.code = data?.error?.code
    throw error
  }
  return data
}

export async function listTurnSnapshotsApi({ sessionId, turnId }) {
  const params = new URLSearchParams({
    sessionId: String(sessionId || ''),
    turnId: String(turnId || ''),
  })
  return parseResponse(await fetch(`/api/snapshots?${params.toString()}`, {
    headers: authHeaders(),
  }))
}

export async function listSessionSnapshotsApi(sessionId) {
  const params = new URLSearchParams({ sessionId: String(sessionId || '') })
  return parseResponse(await fetch(`/api/snapshots?${params.toString()}`, {
    headers: authHeaders(),
  }))
}

export async function getSnapshotDiffApi(id) {
  const params = new URLSearchParams({ id: String(id || '') })
  return parseResponse(await fetch(`/api/snapshots/diff?${params.toString()}`, {
    headers: authHeaders(),
  }))
}

export async function restoreSingleSnapshotApi(id) {
  return parseResponse(await fetch('/api/snapshots/restore', {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify({ id: String(id || '') }),
  }))
}

export async function rewindTurnSnapshotsApi({ sessionId, turnId, toolCallId = null }) {
  return parseResponse(await fetch('/api/snapshots/rewind', {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify({
      sessionId: String(sessionId || ''),
      turnId: String(turnId || ''),
      ...(toolCallId ? { toolCallId: String(toolCallId) } : {}),
    }),
  }))
}
