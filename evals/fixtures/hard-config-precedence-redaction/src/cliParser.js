export function parseCliConfig(argv = []) {
  const result = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i])
    if (!token.startsWith('--')) continue
    const eq = token.indexOf('=')
    const rawKey = eq >= 0 ? token.slice(2, eq) : token.slice(2)
    let rawVal = eq >= 0 ? token.slice(eq + 1) : argv[i + 1]
    if (eq < 0 && rawVal !== undefined && !String(rawVal).startsWith('--')) i += 1
    else if (eq < 0) rawVal = 'true'
    const parts = rawKey.split('.')
    let cursor = result
    for (let j = 0; j < parts.length - 1; j += 1) {
      if (!cursor[parts[j]] || typeof cursor[parts[j]] !== 'object') cursor[parts[j]] = {}
      cursor = cursor[parts[j]]
    }
    const key = parts[parts.length - 1]
    if (rawVal === 'true') cursor[key] = true
    else if (rawVal === 'false') cursor[key] = false
    else if (/^-?\d+$/.test(String(rawVal))) cursor[key] = Number(rawVal)
    else cursor[key] = rawVal
  }
  return result
}
