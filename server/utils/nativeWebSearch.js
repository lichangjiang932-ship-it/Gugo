export function nativeWebSearchDeclared(row) {
  // Only an explicit native capability counts. Tools, routing endpoints and
  // optional request parameters do not establish that search is enabled.
  const flags = [row?.native_web_search, row?.capabilities?.native_web_search]
    .filter(value => value !== undefined)
  return flags.length > 0 && flags.every(value => value === true)
}

// Rebuild from the current binding so a restored checkpoint cannot inject
// other fields. The declaration only controls tool ordering, never permission.
export function resolveNativeWebSearch(binding, observed, saved) {
  const { userId, sessionId, turnId, modelName, modelProviderId, modelConfigRevision } = binding
  if (!userId || !sessionId || !turnId || !modelName) return null
  const scope = { userId, sessionId, turnId, modelName,
    modelProviderId: modelProviderId ?? null, modelConfigRevision: modelConfigRevision ?? null }
  // A live catalog row supersedes the checkpoint, including explicit withdrawal.
  if (observed !== undefined) {
    if (observed?.modelName !== modelName || observed.enabled !== true) return null
  } else if (!hasNativeWebSearch(saved, scope)) return null
  return Object.freeze({ ...scope, enabled: true })
}

export function hasNativeWebSearch(capability, binding) {
  return capability?.enabled === true && Boolean(binding.userId && binding.sessionId && binding.modelName)
    && capability.userId === binding.userId && capability.sessionId === binding.sessionId
    && capability.turnId === (binding.turnId ?? binding.id) && Boolean(capability.turnId)
    && capability.modelName === binding.modelName
    && capability.modelProviderId === (binding.modelProviderId ?? null)
    && capability.modelConfigRevision === (binding.modelConfigRevision ?? null)
}
