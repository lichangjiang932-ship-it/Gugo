import { PRIOR_TURN_OUTCOME_MARKER } from './controlMarkers.js'
import { createHash } from 'node:crypto'
import { redactSensitiveText } from '../../../shared/sensitiveText.js'

// These are pacing signals, not verification of the task. Count a bounded
// number of distinct host receipts; never infer progress from a plan, model
// text, call ID, elapsed time, directory listing or repeated window.
const MAX_MARKS = 64
const hashPattern = /^[a-f0-9]{64}$/u

export function restoreMilestones(raw) {
  const ids = raw?.ids
  if (!Array.isArray(ids) || ids.length > MAX_MARKS || !ids.every(id => typeof id === 'string' && hashPattern.test(id))
    || new Set(ids).size !== ids.length || !Number.isSafeInteger(raw.iteration) || raw.iteration < 0) return {ids:[],iteration:-1}
  const marks = { ids: [...ids], iteration: raw.iteration }
  if (ids.length && raw.researchIteration === raw.iteration) marks.researchIteration = raw.iteration
  return marks
}

// Keep network results as pacing signals only. Never persist source text,
// query strings or URLs in the progress counter, or count a fragment twice.
function sourceUrl(value) {
  if (typeof value !== 'string') return null
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol)) return null
  url.hash = ''
  return url.href
}

function proof(name, result, epoch) {
  if (name === 'fetch_url') {
    const url = sourceUrl(result.url)
    return url && typeof result.markdown === 'string' && result.markdown.trim() ? ['source', url] : null
  }
  if (name === 'web_search' && Array.isArray(result.results)) {
    const urls = result.results.filter(hit => typeof hit?.title === 'string' && hit.title.trim())
      .map(hit => sourceUrl(hit.url)).filter(Boolean)
    return urls.length ? ['search', ...new Set(urls.sort())] : null
  }
  const target = result.absolutePath || result.path
  if (['write_file','edit_file'].includes(name) && target && result.changed !== false && hashPattern.test(result.sha256)) {
    return ['version',target,result.sha256]
  }
  if (name === 'inspect_visual_artifact' && target && result.renderer && result.bytes > 0
    && (result.image?.captured === true || result.image?.data)) {
    // A screenshot of an animation can change bytes on every call. Only
    // count the same target/page once between actual workspace changes.
    return ['render',target,result.page || 1,epoch]
  }
  if (name.startsWith('create_') && result.artifactId && result.filename && !result.formatValidationPolicyBlocked) {
    return ['artifact',result.artifactId]
  }
  if (name === 'run_project_check' && result.exitCode === 0 && !result.timedOut && result.cwd) {
    return ['project', result.cwd, result.check || result.script || result.kind || '', epoch]
  }
  return null
}

export function recordMilestone(marks,call,result,observation,epoch,savedDraft = false) {
  if (!observation?.executed || !Number.isSafeInteger(observation.iteration) || observation.iteration < 0
    || call.dynamicToolRegistrationId || typeof call.name !== 'string' || marks.ids.length >= MAX_MARKS
    || result?.ok !== true || result.executed === false || result.dryRun || result.dry_run || result.denied
    || result.cancelled || result.interrupted || result.requiresUserVerification || result.truncated || result._truncated) return
  // Only an activated host skill changes the instructions for the next step.
  // A discovery result or repeated activation cannot buy another retry.
  let key = proof(call.name, result, epoch)
  if (call.name === 'load_skill' && result.activated === true && !result.alreadyLoaded
    && typeof result.skillId === 'string' && result.skillId.trim() && result.skillId === call.args?.skill_id) {
    key = ['skill', result.skillId]
  }
  // The ledger checked the turn owner and digest. Re-keying identical bytes
  // does not create new work. This never counts as a write or publication.
  if (savedDraft && call.name === 'draft_text' && call.args.text.trim()) key = ['draft', call.args.text]
  if (!key) return
  const id = createHash('sha256').update(JSON.stringify(key)).digest('hex')
  if (marks.ids.includes(id)) return
  marks.ids.push(id)
  marks.iteration = observation.iteration
  if (call.name === 'fetch_url' || call.name === 'web_search') marks.researchIteration = marks.iteration
  else delete marks.researchIteration
}

export function hasNewMilestone(s, plan) {
  if (plan?.tool !== 'checkpoint_progress' || plan.cycle?.mode !== 'observe' || !plan.cycle.active
    || plan.cycle.lastCall || s.appliedSteeringIds?.size || s.mutationSteeringPending) return false
  const previous = s.executionShortStepContinuation
  const latest = s.taskWork?.milestoneIteration?.()
  if (!Number.isSafeInteger(latest) || latest < 0 || latest !== s.iter-1) return false
  if (!previous) return !s.reasoningRunawayRetries
  return !previous.repetition && Number.isSafeInteger(previous.progressMark)
    && previous.iteration < s.iter && s.taskWork.progressMark() > previous.progressMark
}

export function remainingStepContext(state) {
  const usage = state.modelContextUsage
  const occupied = Math.max(usage?.inputTokens || 0, usage?.retainedEstimatedTokens || 0)
  return state.contextWindow > 0 && occupied > 0 ? state.contextWindow - occupied : undefined
}

// Only one extra continuation per turn, after a later, newly evidenced
// milestone. The caller still requires a certified pre-output cancellation,
// a settled invocation, a durable checkpoint and an empty tool queue.
export function allowProgressContinuation(s, plan, error, env = process.env) {
  const previous = s.executionShortStepContinuation
  if (s.reasoningRunawayRetries !== 1 || !previous || previous.tool !== 'checkpoint_progress'
    || error.reasoningLoopDetected || error.reasoningHardLimit || error.unsafeToReplay
    || String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim() || !hasNewMilestone(s,plan)) return false
  const b = s.budget?.snapshot?.()
  if (!b || (b.maxModelCalls > 0 && b.modelCalls + 2 > b.maxModelCalls)
    || (b.maxTotalCalls > 0 && b.used >= b.maxTotalCalls)
    || (b.maxWallMs > 0 && b.elapsed >= b.maxWallMs)) return false
  const space = remainingStepContext(s)
  if ((space !== undefined && space < 8192) || !(s.contextWindow >= 16384)) return false
  const input = space === undefined ? s.contextWindow : s.contextWindow - space
  return !(b.maxModelTokens > 0) || b.maxModelTokens - b.modelTokens >= input + 8192
}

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
    || (m.role === 'system' && !String(m.content).startsWith(PRIOR_TURN_OUTCOME_MARKER)))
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

const HISTORY_LIMIT = 8

// Suggestions only. A search hit must never become an automatic read or
// supply an authority-bearing absolute target.
function hitWindows(items) {
  const windows = []
  for (const item of Array.isArray(items) ? items.slice(0, 40) : []) {
    const file = typeof item?.file === 'string' ? item.file.replaceAll('\\', '/') : ''
    if (!file || file.length > 300 || redactSensitiveText(file) !== file || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)|\p{Cc}/iu.test(file)) continue
    if (!Number.isSafeInteger(item.line) || item.line < 1 || item.line > 10_000_000) continue
    if (windows.some(other => other.file === file && Math.abs(other.line - item.line) < 12)) continue
    windows.push({ file, line: item.line })
    if (windows.length === 4) break
  }
  return windows
}
const STRATEGIES = new Set([
  'relax_filters_or_try_related_terms',
  'narrow_scope_or_use_specific_symbol',
  'inspect_matching_lines',
  'follow_imports_or_callers',
])

// A display label is redacted and truncated. Comparing it for equality used to
// turn distinct long paths and same-sized but different result sets into loops.
// Keep only bounded digests, never snippets or model-supplied guidance.
function fingerprint({ name, args = {} }, result) {
  const hash = createHash('sha256')
  const symbol = name === 'find_symbol'
  const limit = Math.min(Math.max(1, Number(args.max_results) || (symbol ? 20 : 50)), symbol ? 100 : 500)
  hash.update(JSON.stringify([
    name, args.name, args.pattern, args.path || '.', args.file, args.glob, args.file_type,
    args.kind || 'all', args.language, !!args.case_sensitive, !!args.word, !!args.include_references,
    limit, result.total, !!result.truncated, !!result.impact?.truncated,
  ]))
  const hits = result.matches || result.symbols || result.files || result.imports
  for (const group of [hits, result.impact?.callers, result.impact?.tests, result.impact?.dependentTests]) {
    hash.update('|')
    if (!Array.isArray(group)) continue
    for (const hit of group.slice(0, 500)) {
      hash.update(JSON.stringify(typeof hit === 'string' ? hit : [
        hit?.file, hit?.line, hit?.col, hit?.source, hit?.via, hit?.text, hit?.definition,
      ]))
    }
  }
  return hash.digest('hex')
}

function strategy(name, result) {
  if (result.truncated || result.impact?.truncated) return 'narrow_scope_or_use_specific_symbol'
  if (result.total === 0) return 'relax_filters_or_try_related_terms'
  if (name === 'list_imports' || name === 'find_symbol') return 'follow_imports_or_callers'
  return 'inspect_matching_lines'
}

export function restoreSearchMemory(raw) {
  const keys = Array.isArray(raw?.keys)
    ? raw.keys.slice(0, HISTORY_LIMIT).filter(key => typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key))
    : []
  return { keys, strategy: STRATEGIES.has(raw?.strategy) ? raw.strategy : null, hits: hitWindows(raw?.hits) }
}

export function rememberSearch(progress, call, result) {
  const key = fingerprint(call, result)
  const keys = progress.search.keys
  progress.repeated = keys.includes(key) ? Math.min(16, progress.repeated + 1) : 0
  progress.search = {
    keys: [key, ...keys.filter(item => item !== key)].slice(0, HISTORY_LIMIT),
    strategy: strategy(call.name, result),
    hits: /^[a-z]:|^[\\/]/iu.test(result.searched_path || '') ? [] : hitWindows(result.symbols || result.matches),
  }
}
