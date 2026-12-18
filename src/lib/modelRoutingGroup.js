export function isRoutingGroup(name) {
  return typeof name === 'string' && /^(?:magpie\/)?group\/[a-z0-9_.-]+$/i.test(name)
}
