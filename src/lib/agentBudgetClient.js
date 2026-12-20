import { getAuthToken } from './accountClient.js'

export async function requestAgentBudget({ sessionId = '', modelName = '', modelProviderId = '' }, { effort, signal, locale } = {}) {
  const target = { sessionId, modelName, modelProviderId }
  const headers = locale ? { 'Accept-Language': locale } : {}
  const token = getAuthToken()
  if (token) headers.Authorization = `Bearer ${token}`
  const endpoint = '/api/agent/budget'
  const response = effort === undefined
    ? await fetch(`${endpoint}?${new URLSearchParams(target)}`, { headers, signal, cache: 'no-store' })
    : await fetch(endpoint, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...target, effort }), signal,
    })
  const data = await response.json().catch(() => null)
  if (!response.ok || data?.ok !== true || !data.plan || !Array.isArray(data.effortLevels)) {
    throw new Error(data?.error?.message || data?.error || `HTTP ${response.status}`)
  }
  return data
}
