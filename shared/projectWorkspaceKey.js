// A comparison key for already resolved project roots, never a path for IO
// or authorization. '' means unbound; null is invalid and must not match.
export function projectWorkspaceKey(value) {
  if (value == null || value === '') return ''
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) return null
  const raw = value.trim()
  if (!raw) return null
  const drive = /^[a-z]:[\\/]/iu.test(raw)
  const unc = /^(?:\\\\|\/\/)[^\\/]/u.test(raw)
  if (!drive && !unc && !raw.startsWith('/')) return null
  const windows = drive || unc
  const parts = (windows ? raw.replaceAll('\\', '/') : raw)
    .split('/').filter(part => part && part !== '.')
  if (parts.includes('..') || (unc && (parts.length < 2 || parts[0] === '?'))) return null
  const prefix = drive ? '' : unc ? '//' : '/'
  const key = prefix + parts.join('/') + (drive && parts.length === 1 ? '/' : '')
  return windows ? key.toLowerCase() : key
}
