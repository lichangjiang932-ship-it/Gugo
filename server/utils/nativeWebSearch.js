// The context lookup and loop share the turn's AbortSignal. Never reuse an
// endpoint declaration across turns, even for identically named models.
const declarations = new WeakMap()

export function recordNativeWebSearch(input, modelName, row) {
  const { signal, catalogUserId, catalogProviderId, modelConfigRevision } = input
  if (!signal || signal.aborted || !catalogUserId) return
  declarations.delete(signal)
  // Only an explicit native capability counts. Tools, routing endpoints and
  // optional request parameters do not establish that search is enabled.
  const flags = [row?.native_web_search, row?.capabilities?.native_web_search]
    .filter(value => value !== undefined)
  if (!flags.length || !flags.every(value => value === true)) return
  declarations.set(signal, {
    userId: catalogUserId, modelName, provider: catalogProviderId ?? null,
    revision: modelConfigRevision ?? null,
  })
}

export function hasNativeWebSearch(signal, job) {
  const declaration = declarations.get(signal)
  return Boolean(declaration && !signal.aborted && declaration.userId === job.userId
    && declaration.modelName === job.modelName && declaration.provider === (job.modelProviderId ?? null)
    && declaration.revision === (job.modelConfigRevision ?? null))
}
