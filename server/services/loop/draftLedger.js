import { createHash } from 'node:crypto'
import { storeDraft } from './textDraft.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Current-turn private state, not prompt history. Compaction can remove every
// original tool pair. A checkpoint retains the exact bounded text and binding.
export function createDraftLedger(job, restored) {
  const owner = job?.origin === 'chat' && job.userId && job.sessionId && job.id
    ? digest([job.userId,job.sessionId,job.id]) : null
  const parts = new Map()
  let size=0
  function put(key,text,proof) {
    const receipt=storeDraft({key,text},job.id)
    if (!receipt.ok || !receipt.digest || proof!==receipt.digest) return
    if (parts.has(key)) { size-=parts.get(key).length; parts.delete(key) }
    while (parts.size>=16 || size+text.length>96000) {
      const first=parts.keys().next().value
      size-=parts.get(first).length
      parts.delete(first)
    }
    parts.set(key,text)
    size+=text.length
    return true
  }
  if (owner && restored?.owner===owner && Array.isArray(restored.parts) && restored.parts.length<=16
    && restored.checksum===digest([owner,restored.parts])) {
    for (const part of restored.parts) if (part) put(part.key,part.text,part.digest)
  }
  return {
    observe(call,r,observation) {
      if (!owner || call.name!=='draft_text' || call.dynamicToolRegistrationId || !observation?.executed
        || r?.ok!==true || r.executed===false || r.viewOnly || r.truncated || r._truncated || r.dryRun || r.dry_run
        || r.cancelled || r.interrupted || r.denied || r.requiresUserVerification || r.key!==call.args?.key) return
      return put(r.key,call.args.text,r.digest)
    },
    clear(){parts.clear();size=0},
    read(scope) {
      if (!owner || digest([scope?.userId,scope?.sessionId,scope?.id])!==owner) return null
      return new Map(parts)
    },
    snapshot() {
      if (!owner || !parts.size) return {}
      const entries=Array.from(parts,([key,text])=>({key,text,digest:storeDraft({key,text},job.id).digest}))
      return {draftLedger:{owner,parts:entries,checksum:digest([owner,entries])}}
    },
  }
}
