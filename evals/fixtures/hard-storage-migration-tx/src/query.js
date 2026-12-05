export function listByPrefix(dataMap, prefix = '') {
  const out = []
  for (const [key, value] of dataMap.entries()) {
    if (key.startsWith(prefix)) out.push({ key, value })
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}
