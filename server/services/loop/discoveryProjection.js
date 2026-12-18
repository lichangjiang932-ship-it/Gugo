// After changes, older directory/search dumps compete with the actual files
// and checks for space. Project just the index, never an executable receipt.
// Keep the source transcript intact for authorization, verification and retry.
function summarize(name, row) {
  if (name === 'list_directory' && Array.isArray(row.entries)) {
    return {path:row.path, entries:row.entries.slice(0,24).map(({name,type})=>({name,type}))}
  }
  if (name === 'grep_code' && Array.isArray(row.matches)) {
    return {pattern:row.pattern, searched_path:row.searched_path,
      matches:row.matches.slice(0,16).map(({file,line,col,text})=>({file,line,col,text:typeof text==='string'?text.slice(0,90):undefined}))}
  }
  return null
}

function discoveryIndex(message) {
  if (typeof message.content !== 'string' || message.content.length < 2000) return message
  try {
    const r = JSON.parse(message.content)
    if (r?.ok !== true || r.truncated !== false || r.executed === false || r.error || r.denied || r._truncated
      || r.dryRun || r.dry_run || r.requiresUserVerification || r.cancelled || r.interrupted) return message
    const index = summarize(message.name,r)
    if (!index) return message
    const content = JSON.stringify({ok:true,truncated:true,priorDiscovery:true,total:r.total,
      note:'Index only, before later changes. Read the current target for exact contents.',...index})
    return content.length < message.content.length * 0.75 ? {...message,content} : message
  } catch { return message }
}

// Repeated failures can leave several copies of the same prompt, obsolete
// checklists and failure reports in front of a one-fragment draft call.
// Only project adjacent, identical requests with no substantive tool work.
export function projectRepeatedDraftHistory(messages) {
  const current = messages.findLastIndex(m => m.role === 'user')
  const goal = messages[current]?.content
  if (typeof goal !== 'string' || !goal.trim()) return messages
  let start = current
  for (let i = current - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.providerReplay || m.meta?.compaction) break
    if (m.role !== 'user') continue
    if (m.content !== goal) break
    const prior = messages.slice(i + 1, start)
    if (!prior.some(item => item.role === 'system' && /^\[PRIOR TURN OUTCOME\]\s*\{"state":"(?:failed|blocked)"/u.test(item.content))) break
    if (prior.some(item => (item.role === 'tool' && !isPrivateDraftReceipt(item))
      || item.tool_calls?.some(call => !isPrivateDraftControl(call.function?.name)))) break
    start = i
  }
  if (start === current) return messages
  return messages.filter((m, i) => i < start || i >= current
    || (m.role === 'system' && !String(m.content).startsWith('[PRIOR TURN OUTCOME]')))
}

function isPrivateDraftControl(name) {
  return name === 'manage_todos' || name === 'draft_text'
}

function isPrivateDraftReceipt(item) {
  if (item.name === 'manage_todos') return true
  if (item.name !== 'draft_text') return false
  try {
    const receipt = JSON.parse(item.content)
    return receipt.ok === true && receipt.published === false && !receipt.requiresUserVerification
  } catch { return false }
}

export function projectPriorDiscovery(messages) {
  if (!Array.isArray(messages)) return messages
  const start = messages.findLastIndex(m=>m.role==='user')
  if (start < 0 && !messages.some(m=>m.meta?.compaction === true)) return messages
  const candidates = new Map()
  let boundary = -1, batches = 0
  for (let i=messages.length-1; i>start; i--) {
    const m = messages[i]
    if (m.providerReplay) return messages
    if (m.role === 'assistant' && m.tool_calls?.length) {
      batches++
      if (batches===2) boundary = i
      if (batches>2) for(const call of m.tool_calls) {
        if (call.id && ['list_directory','grep_code'].includes(call.function?.name)) candidates.set(call.id,call.function.name)
      }
    }
  }
  if (!candidates.size) return messages
  let changed = false
  const result = messages.map((m,i)=>{
    if (i<=start || i>=boundary || m.role!=='tool' || !m.name || candidates.get(m.tool_call_id)!==m.name) return m
    const next=discoveryIndex(m)
    if (next!==m) changed=true
    return next
  })
  return changed ? result : messages
}
