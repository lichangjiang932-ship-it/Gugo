import { readSessionToolDisclosures, unionDisclosedToolNames, writeSessionToolDisclosures } from '../sessionToolDisclosureStore.js'

const recordedByRuntime = new WeakMap()

/** A cache hint for the schemas being offered, never an authorization receipt. */
export function recordDisclosedDynamicTools(s) {
  const userId = s.job?.userId, sessionId = s.job?.sessionId
  if (!userId || !sessionId) return
  const names = [...(s.dynamicallyMountedToolNames || [])].map(String)
    .filter(name => name && !s.d.isFileArtifactTool(name))
  const recorded = recordedByRuntime.get(s) || new Set()
  if (!names.some(name => !recorded.has(name))) return
  const written = writeSessionToolDisclosures({ userId, sessionId, names: unionDisclosedToolNames({
    disclosed: readSessionToolDisclosures({ userId, sessionId }), selected: names,
  }) })
  for (const name of written) recorded.add(name)
  recordedByRuntime.set(s, recorded)
}
