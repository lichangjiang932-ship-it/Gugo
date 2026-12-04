const MAX_LAUNCHES = 16

export function normalizeExternalAppLaunches(entries) {
  return (Array.isArray(entries) ? entries : []).filter(entry => typeof entry?.label === 'string'
    && entry.label.length > 0 && entry.label.length <= 200).slice(-MAX_LAUNCHES)
    .map(entry => ({ label: entry.label, verified: entry.verified === true }))
}

function launchedApplication(command) {
  const text = String(command || '')
  if (!/\b(?:start|Start-Process)\b/iu.test(text)) return null
  const paths = [...text.matchAll(/["']([^"'\r\n]+[.](?:lnk|exe))["']/giu)]
  const target = paths.at(-1)?.[1]?.split(/[\\/]/u).at(-1)?.replace(/[.](?:lnk|exe)$/iu, '')
  return target && target.length <= 200 ? target : null
}

function comparableTitle(label) {
  return String(label).replace(/\s+\d+(?:[.]\d+)*(?:\s+(?:CE|Community|Edition))*$/iu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

/** A successful shell submission is not evidence that an application window exists. */
export function recordExternalAppEvidence(s, call, result) {
  if (result?.ok !== true || result.isError === true) return
  if (call?.name === 'bash_background') {
    const label = launchedApplication(call.args?.command)
    if (!label) return
    const pending = normalizeExternalAppLaunches(s.externalAppLaunches).filter(entry => entry.label !== label)
    if (pending.length >= MAX_LAUNCHES) s.externalAppLaunchOverflow = true
    s.externalAppLaunches = [...pending, { label, verified: false }].slice(-MAX_LAUNCHES)
    return
  }
  if (!/^mcp__.+__(?:Snapshot|Screenshot|State[_-]?Tool)$/iu.test(String(call?.name || ''))) return
  // Accept a distinct, successful window-inspection receipt, never process_list,
  // model prose, a file with a matching name, or an arbitrary occurrence in logs.
  const text = (Array.isArray(result.content) ? result.content : [])
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text.slice(0, 64_000)).join('\n').slice(0, 128_000)
  const titles = text.split(/\r?\n/u).flatMap(line => {
    const match = line.match(/^\s*(?:Active\s+Window|Foreground\s+Window|Window\s+Title)\s*[:：]\s*(.+)$/iu)
    return match ? [comparableTitle(match[1])] : []
  })
  s.externalAppLaunches = normalizeExternalAppLaunches(s.externalAppLaunches).map(entry => {
    const target = comparableTitle(entry.label)
    return { ...entry, verified: entry.verified || (target.length >= 4 && titles.some(title => title.includes(target))) }
  })
}

export function hasUnverifiedExternalAppLaunch(s) {
  return s.externalAppLaunchOverflow === true || normalizeExternalAppLaunches(s.externalAppLaunches).some(entry => !entry.verified)
}
