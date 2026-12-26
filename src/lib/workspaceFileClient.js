import { getAuthToken } from './accountClient.js'

async function workspaceRequest(endpoint, input, { signal, fetchImpl = fetch } = {}) {
  const credential = getAuthToken()
  const response = await fetchImpl('/api/local-files/' + endpoint, {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'Content-Type': 'application/json', ...(credential ? { Authorization: 'Bearer ' + credential } : {}) },
    body: JSON.stringify(input),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok !== true) {
    const cause = payload?.error
    throw Object.assign(new Error(typeof cause === 'string' ? cause : cause?.message || 'Workspace file request failed (' + response.status + ')'), {
      code: cause?.code || 'WORKSPACE_FILE_UNAVAILABLE', statusCode: response.status,
    })
  }
  if (signal?.aborted || credential !== getAuthToken()) {
    throw signal?.reason || new DOMException('Workspace identity changed', 'AbortError')
  }
  return payload
}

export async function searchWorkspaceFiles({ workspacePath, query, limit = 50, signal, fetchImpl } = {}) {
  if (!workspacePath || !String(query || '').trim()) return { items: [], truncated: false }
  const payload = await workspaceRequest('workspace-search', { workspacePath, query, limit }, { signal, fetchImpl })
  if (!Array.isArray(payload.items)) throw Object.assign(new Error('Invalid workspace search response'), { code: 'WORKSPACE_FILE_UNAVAILABLE' })
  return { items: payload.items.filter(item => item?.kind === 'file' && typeof item.path === 'string' && item.path), truncated: payload.truncated === true }
}

export async function openWorkspaceFile({ workspacePath, path, signal, fetchImpl } = {}) {
  const payload = await workspaceRequest('workspace-open', { workspacePath, path }, { signal, fetchImpl })
  const file = payload.file
  if (!file?.workspaceFile || !/^workspace-[a-f0-9]{64}$/u.test(file.id)
    || typeof file.filename !== 'string' || typeof file.path !== 'string'
    || !/^\/api\/local-files\/workspace-file\/[A-Za-z0-9_-]{32}$/u.test(file.url)) {
    throw Object.assign(new Error('Invalid workspace file response'), { code: 'WORKSPACE_FILE_UNAVAILABLE' })
  }
  // Only the dedicated workspace reader supplied this metadata. It must never
  // be treated as a verified/retained job output or publication.
  const directFile = {
    id: file.id, filename: file.filename, path: file.path, type: file.type || 'file',
    mimeType: file.mimeType || 'application/octet-stream', size: Number(file.size) || 0,
    url: file.url, relativePath: file.relativePath || '', previewUnavailable: file.previewUnavailable || '',
    workspaceFile: true,
  }
  return { messageId: '', content: '', preview: null, directFile }
}
