// Buggy implementation to be fixed by the agent
export function parseEnvText(text = '') {
  const result = {}
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const [key, value] = trimmed.split('=')
    if (!key) continue
    result[key] = (value || '').replace(/^"|"$/g, '')
  }
  return result
}
