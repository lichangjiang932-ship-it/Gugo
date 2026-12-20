import { createHash } from 'node:crypto'
import { parse } from 'parse5'
import { collectPostWriteDiagnostics } from '../../utils/postWriteDiagnostics.js'

// Only data fields. Never interpolate drafts into commands, paths, URLs,
// approval decisions, old_string, or arbitrary nested tool parameters.
const fields = new Map([['write_file','content'],['edit_file','new_string'],['create_html_app','html'],['create_pdf','markdown']])
const keyPattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/
const fingerprint = (turn,key,text) => createHash('sha256').update(JSON.stringify([turn,key,text])).digest('hex')

export function storeDraft({ key, text, line, excerpt } = {}, turn) {
  if (line && typeof excerpt === 'string') return {ok:true,key,line,excerpt,viewOnly:true,published:false}
  if (!turn || !keyPattern.test(typeof key === 'string' ? key : '') || typeof text !== 'string' || !text.length || text.length > 24000) {
    return { ok:false, code:'invalid_tool_arguments', error:'Expected a short key and 1–24000 characters of text.' }
  }
  return { ok:true, key, chars:text.length, digest:fingerprint(turn,key,text), published:false,
    note:'Draft only. Use @draft(key1,key2) as the full text field of the real writer. Include separators in your parts.' }
}

export function confirmsPart(receipt, turn, key, text) {
  return receipt?.ok === true && receipt.executed !== false && !receipt.viewOnly
    && !receipt.truncated && !receipt._truncated && !receipt.dry_run && !receipt.dryRun
    && !receipt.cancelled && !receipt.denied && !receipt.interrupted && !receipt.requiresUserVerification
    && receipt.key === key && typeof text === 'string' && receipt.digest === fingerprint(turn, key, text)
}

function accepted(call, receipt, turn) {
  if (!receipt || receipt.role !== 'tool' || receipt.name !== 'draft_text' || !call.id || receipt.tool_call_id !== call.id) return null
  try {
    const r = JSON.parse(receipt.content)
    const args = JSON.parse(call.function.arguments)
    const check = storeDraft(args, turn)
    if (check.ok && !check.viewOnly && confirmsPart(r, turn, args.key, args.text)) return args
  } catch { /* A summary or partial receipt is not reusable source. */ }
  return null
}

function collect(s) {
  const verified = s.taskWork?.draftParts?.(s.job)
  if (verified) return verified
  const saved = new Map()
  const messages = s.convo || []
  const user = messages.findLastIndex(m => m.role === 'user')
  // Semantic compaction can replace the entire user prefix. In that
  // case only accept pairs whose digest matches this exact turn.
  if (user < 0 && !s.job?.id) return saved
  for (let i = user+1; i < messages.length; i++) {
    const m = messages[i]
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue
    for (const [j,call] of m.tool_calls.entries()) {
      if (call.function?.name !== 'draft_text') continue
      const result = messages[i+1+j]
      if (result?.role==='tool' && result.name === 'draft_text' && result.tool_call_id === call.id) {
        try {
          const receipt = JSON.parse(result.content)
          if (receipt.viewOnly === true || receipt.executed === false) continue
        } catch { /* malformed receipts invalidate the collected source */ }
      }
      const valid = accepted(call,result,s.job.id)
      if (!valid) saved.clear()
      else saved.set(valid.key,valid.text)
    }
  }
  return saved
}

function draftExcerpt(call, receipt, turn) {
  if (call?.function?.name !== 'draft_text') return call
  const args = accepted(call,receipt,turn)
  if (!args || args.text.length < 4800) return call
  const tail = 1400 // immutable prefix: do not shrink this call again on the next append
  const text = args.text.slice(0,440) + '\n[… excerpt only; full part retained under this key …]\n' + args.text.slice(-tail)
  return {...call,function:{...call.function,arguments:JSON.stringify({...args,text})}}
}

function compactWriter(call, result, saved) {
  const field = fields.get(call?.function?.name)
  if (!field || !saved.size || result?.role !== 'tool' || result.tool_call_id !== call.id || result.name !== call.function.name) return call
  try {
    const receipt = JSON.parse(result.content)
    if (!receipt?.ok || receipt.executed === false || receipt.truncated || receipt._truncated || receipt.dryRun || receipt.dry_run) return call
    const args = JSON.parse(call.function.arguments)
    if (typeof args[field] !== 'string' || args[field].length < 4800 || args[field].length > 96000) return call
    if (saved.size > 16 || [...saved.values()].join('') !== args[field]) return call
    args[field] = '@draft(' + [...saved.keys()].join(',') + ')'
    return {...call,function:{...call.function,arguments:JSON.stringify(args)}}
  } catch { return call }
}

// Contract only the provider view, never the checkpoint or approved source.
// Only complete paired drafts can be shortened. Their receipts retain the
// digest; native signed conversations must be replayed byte-for-byte.
export function projectDrafts(messages, turn) {
  if (!turn || !Array.isArray(messages)) return messages
  const start = messages.findLastIndex(m=>m.role==='user')
  if (!messages.some((m,i)=>i>start && m.name==='draft_text')) return messages
  const last = messages.findLastIndex(m=>m.role==='tool' && m.name==='draft_text')
  const saved = collect({convo:messages,job:{id:turn}})
  let changed=false
  const projected=messages.map((m,i)=>{
    if (i<=start || m.role!=='assistant' || m.providerReplay || !m.tool_calls?.length) return m
    const calls = m.tool_calls.map((call,j)=>i > last
      ? compactWriter(call,messages[i+1+j],saved)
      : draftExcerpt(call,messages[i+1+j],turn))
    if (!calls.some((c,k)=>c!==m.tool_calls[k])) return m
    changed=true
    return {...m,tool_calls:calls}
  })
  return changed ? projected : messages
}

function unavailable(call) {
  return { ...call, parseError:{ok:false, executed:false, code:'DRAFT_UNAVAILABLE',
    error:'Draft parts missing, changed, or too large. Check current receipts and draft the missing content again. Nothing was written.'} }
}

function revise(s,call) {
  const {key,line,replace,text} = call.args
  const previous = collect(s).get(key)
  if (!previous) return unavailable(call)
  let args
  if (line !== undefined) {
    if (replace !== undefined || text !== undefined || !Number.isSafeInteger(line) || line<1) return unavailable(call)
    const rows=previous.split(/\r\n?|\n/u)
    if (line>rows.length) return unavailable(call)
    const excerpt=rows.slice(Math.max(0,line-4),line+3).map((r,i)=>Math.max(1,line-3)+i+': '+r.slice(0,320)).join('\n')
    args={key,line,excerpt}
  } else {
    if (typeof replace!=='string' || !replace || typeof text!=='string'
      || previous.indexOf(replace)===-1 || previous.indexOf(replace)!==previous.lastIndexOf(replace)) return unavailable(call)
    args={key,text:previous.replace(replace,()=>text)}
    if (args.text.length>24000) return unavailable(call)
  }
  return {...call,args,argumentsText:JSON.stringify(args)}
}

// References to earlier updates in this batch must survive checkpointing as
// references until those calls have real receipts. Independent parts can run together.
export function prepareDraftBatch(s, calls) {
  const updates = new Map()
  return calls.map((call, index) => {
    const prepared = expandDraft(s, call, updates)
    if (call.name === 'draft_text' && call.args?.line === undefined && typeof call.args?.key === 'string') {
      updates.set(call.args.key, index)
    }
    return prepared
  })
}

export function resolveBatchDraft(s, call, calls) {
  const saved = collect(s)
  const confirmed = call.draftDependencies.every(({ key, index }) => {
    const prior = calls[index]
    return prior?.name === 'draft_text' && prior.checkpointStatus === 'completed'
      && !prior.dynamicToolRegistrationId && confirmsPart(prior.checkpointResult, s.job.id, key, saved.get(key))
  })
  delete call.draftDependencies
  Object.assign(call, confirmed ? expandDraft(s, call) : unavailable(call))
}

export function expandDraft(s, call, updates = null) {
  if (call.name==='draft_text' && !call.parseError) {
    if (!call.args || call.args.excerpt !== undefined || s.job?.origin!=='chat' || !s.job.id || s.appliedSteeringIds?.size) return unavailable(call)
    if (call.args.line !== undefined || call.args.replace !== undefined) {
      const key = call.args.key
      if (updates?.has(key)) return { ...call, draftDependencies: [{ key, index: updates.get(key) }] }
      return revise(s,call)
    }
  }
  const field = fields.get(call.name)
  if (!field || call.parseError || typeof call.args?.[field] !== 'string') return call
  const reference = call.args[field]
  if (!reference.startsWith('@draft(') || !reference.endsWith(')')) return call
  if (s.job?.origin !== 'chat' || !s.job.id || s.appliedSteeringIds?.size || s.explicitReadOnlyConstraint
    || s.explicitToolFree || s.approvalMode === 'plan' || !s.activeToolSpecs?.some(t=>t.function?.name === 'draft_text')) return unavailable(call)
  if (reference.length > 700) return unavailable(call)
  const keys = reference.slice(7,-1).split(',').map(k=>k.trim())
  if (keys.length > 16 || !keys.every(k=>keyPattern.test(k)) || new Set(keys).size !== keys.length) return unavailable(call)
  if (updates?.size) {
    const pending = keys.filter(key => updates.has(key))
    if (pending.length) return { ...call, draftDependencies: pending.map(key => ({ key, index: updates.get(key) })) }
  }
  const saved = collect(s)
  const missing = keys.filter(k=>!saved.has(k))
  if (missing.length) {
    const refused=unavailable(call)
    refused.parseError.error='No file written. Missing current parts: '+missing.join(', ')+'. Do not recreate other parts. If you already edited a project file, prefer its current source reference.'
    return refused
  }
  const text = keys.map(k=>saved.get(k)).join('')
  if (text.length > 96000) return unavailable(call)
  const issue = draftDiagnostic(call,text,keys,saved)
  if (issue) return {...call,parseError:issue}
  const args = { ...call.args, [field]:text }
  return { ...call, args, argumentsText:JSON.stringify(args) }
}

// Parse only. No resource loader, browser invocation or execution of user code.
// Keep source, diagnostics and paths out of the failure returned to the model.
function checkScripts(source) {
  if (!/<script\b/iu.test(source)) return null
  const doc = parse(source, { sourceCodeLocationInfo: true, scriptingEnabled: false })
  const stack = [doc]
  while (stack.length) {
    const node = stack.pop()
    // Visit in document order. Template bodies live in a separate fragment.
    if (node.tagName !== 'script' || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--) stack.push(node.childNodes[i])
      continue
    }
    const kind = (node.attrs.find(attr => attr.name === 'type')?.value || '').trim().toLowerCase()
    if (node.attrs.some(attr => attr.name === 'src') || !['', 'text/javascript', 'application/javascript', 'module'].includes(kind)) continue
    const loc = node.sourceCodeLocation?.startTag
    if (!loc) continue
    const script = node.childNodes.map(child => child.value).join('')
    const [issue] = collectPostWriteDiagnostics(kind === 'module' ? 'inline.mjs' : 'inline.js', script)
    if (issue) return { ...issue, line: loc.endLine + (issue.line || 1) - 1 }
  }
  return null
}

function locate(keys, saved, line) {
  let preceding = 0
  for (const key of keys) {
    const text = saved.get(key)
    const end = preceding + text.split(/\r\n?|\n/u).length
    if (line < end || key === keys.at(-1)) return key + ':' + Math.max(1,line-preceding)
    preceding = end-1
  }
  return 'unknown'
}

export function draftDiagnostic(call,text,keys,saved) {
  const target = call.name === 'create_html_app' ? 'index.html' : call.name === 'write_file' ? call.args.path : null
  if (!target || typeof target !== 'string') return null // replacement fragments are not files
  let issue
  try {
    issue = /\.html?$/iu.test(target) ? checkScripts(text) : collectPostWriteDiagnostics(target,text)[0]
  } catch { issue = {message:'parse unavailable'} }
  if (!issue) return null
  const line = issue.line || 1
  const duplicate = /already been declared/iu.test(issue.message)
  return {ok:false, executed:false, retryable:false, code:'DRAFT_SYNTAX_ERROR',
    error:'No file written. ' + (duplicate ? 'Duplicate declaration' : 'Syntax check failed')
      + ' at output line ' + line + ' (draft ' + locate(keys,saved,line) + '). '
      + 'Inspect that part with draft_text(key, line) or replace an exact excerpt with draft_text(key, replace, text). Then retry the same writer with the same ordered keys.'}
}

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
