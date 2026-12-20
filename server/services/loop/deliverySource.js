import { isDeepStrictEqual } from 'node:util'
import { normalizeToolCalls, validateToolCall } from '../../utils/toolCallHarness.js'
import { parseToolResultMessage } from './heuristics/capabilityChecks.js'
import { LIVE_STEERING_GUARD_MARKER } from './heuristics/directoryReview.js'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { draftDiagnostic } from './textDraft.js'
import { canForceHtmlSource, confirmedHtmlSource, safeConfirmedFile, temporaryHtmlPath } from './existingHtmlDelivery.js'

const hash = text => createHash('sha256').update(text).digest('hex')
const key = target => process.platform === 'win32' ? path.normalize(target).toLowerCase() : path.normalize(target)
const tool = 'create_html_app'
const MARKER = '[CURRENT OUTPUT] '

function candidate(s) {
  const root = s.verificationProjectDirectory
  if (!root || !path.isAbsolute(root)) return null
  const files = new Map()
  for (const [file,sha] of Object.entries(s.mutationContentBinding?.serialize?.() || {})) {
    if (!/\.html?$/iu.test(file) || path.basename(file).startsWith('_') || !/^[a-f0-9]{64}$/u.test(sha)) continue
    const target = path.resolve(root,file)
    const rel = path.relative(root,target)
    if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..'+path.sep) || temporaryHtmlPath(rel)) continue
    if (files.has(key(target)) && files.get(key(target)).sha !== sha) return null
    files.set(key(target),{target,sha})
  }
  return files.size === 1 ? files.values().next().value : null
}

// Publication is a separate, explicit, approved tool call. A path, an old
// session ID or a read receipt alone can never stand in for a current write
// or a positive host-bound confirmation of one fingerprinted existing file.
export function deliverySource(s) {
  const decision = s.restoredState?.completionGuards?.existingHtmlDecision
  const confirmed = confirmedHtmlSource(s)
  if (decision?.approved && !confirmed) return null
  if (s.job?.origin !== 'chat' || !s.job.id || !s.job.sessionId || !s.job.userId
    || !s.requiresPersistedArtifact || !s.localArtifactPublicationAllowed || (!s.mutationExecutionObserved && !confirmed)
    || s.appliedSteeringIds?.size || s.approvalMode === 'plan' || s.explicitReadOnlyConstraint || s.explicitToolFree
    || s.toolsConfig?.editExistingPaths || s.artifactRevisionMode === 'replace_original' || s.hasRequiredArtifacts?.()
    || !s.expectedArtifactTools?.has(tool) || !s.stepArtifactTools?.has(tool)) return null
  const origin = s.d?.getToolMetadata?.('read_file',{userId:s.job.userId})?.origin
  if (origin && origin !== 'builtin') return null
  if (confirmed && (origin !== 'builtin' || s.d?.getToolMetadata?.(tool,{userId:s.job.userId})?.origin !== 'builtin'
    || !s.context?.tools || s.context.tools.execute !== undefined)) return null
  const tools = new Set(s.activeToolSpecs?.map(t=>t.function?.name))
  if (!tools.has(tool) || !tools.has('read_file') || s.disabledToolValidationError?.('read_file') || s.disabledToolValidationError?.(tool)) return null
  const file = confirmed || candidate(s)
  if (!file || (!confirmed && file.sha === decision?.sha)) return null
  const {userId,sessionId,id} = s.job
  const token = '@source(' + hash(JSON.stringify([userId,sessionId,id,file.target,file.sha])).slice(0,24) + ')'
  return {...file,userId,sessionId,turnId:id,token}
}

export function deliveryCue(s) {
  const ref = deliverySource(s)
  const decision = s.restoredState?.completionGuards?.existingHtmlDecision
  if (!ref && decision && !s.hasRequiredArtifacts?.()) {
    return MARKER + (decision.approved
      ? 'The approved existing file is no longer available at its confirmed version. Do not recopy or substitute it. Report the blocker.'
      : 'Do not reuse or retype the old page. Generate a fresh self-contained HTML document directly with create_html_app.')
      + ' Use only the artifactId from successful publication.'
  }
  const source = ref?.existing
    ? 'The user approved the exact existing HTML as a separate download. Do not claim it was newly edited or tested.'
    : 'One HTML output edited in this turn is available for publication. Keep working on the same file if a check failed.'
  return ref ? MARKER + source + ' When ready, call create_html_app with title and exactly html="' + ref.token + '". The host will reauthorize, check the hash and validate it. Do not copy the page into draft_text, retype its source, or use a file path as an artifact ID. Use only the artifactId from successful publication.' : ''
}

export function publicationHandoff(s) {
  if (s.needsDeliverableSelection?.() || !s.requiresPersistedArtifact) return null
  const last=s.convo?.findLast(m=>m.role==='user' || m.role==='tool')
  if (s.forcedArtifactRequestPending?.()) {
    const source = s.forcedArtifactToolName === tool && s.expectedArtifactTools?.size === 1 ? deliverySource(s) : null
    return canForceHtmlSource(s, source) ? source : null
  }
  if (last?.role === 'user' && s.restoredState?.completionGuards?.existingHtmlDecision?.approved) {
    return deliverySource(s)
  }
  if (last?.role!=='tool' || last.name!=='set_deliverables') return null
  try {
    const {code,ok}=JSON.parse(last.content)
    if (ok!==false || !['deliverable_artifact_scope_mismatch','deliverable_artifact_provenance_mismatch',
      'required_deliverable_not_selected'].includes(code)) return null
  } catch { return null }
  return deliverySource(s)
}

export function publicationTools(tools,source) {
  if (!source) return tools
  return tools.filter(spec=>spec.function?.name===tool).map(spec=>{
    const {parameters}=spec.function
    return {...spec,function:{...spec.function,parameters:{...parameters,
      properties:{...parameters.properties,html:{type:'string',enum:[source.token],
        description:'Use this exact reference to publish the authorized file. Do not retype file contents.'}}}}}
  })
}

export function refreshDeliveryCue(s) {
  const text=deliveryCue(s)
  const last=s.convo.findLastIndex(m=>m.role==='system' && m.content?.startsWith?.(MARKER)
    && m.content.endsWith('Use only the artifactId from successful publication.'))
  if (last>=0) s.convo.splice(last,1)
  if (s.job?.origin==='chat' && s.mutationExecutionRequested && s.iter>=6
    && !s.convo.some(m=>m.role==='system' && m.content?.startsWith?.('[WORK PACE] '))) {
    const b=s.budget?.snapshot?.()
    if (s.iter>=12 || (b?.modelMs||0)+(b?.elapsed||0)>=90000) s.convo.push({role:'system',
      content:'[WORK PACE] Converge on the user’s requested output now. Reuse existing work and fresh reports. Separate auxiliary scripts from the deliverable. Test only a changed behavior or an unresolved requirement, batch independent checks and avoid long duplicate processes. Do not weaken tests. Publish a verified output without rewriting it, or state a concrete blocker.'})
  }
  if (text) s.convo.push({role:'system',content:text})
}

function invalid() {
  return Object.assign(new Error('No page published. The source reference is unavailable or its version changed. Check the current project file and use only a current output reference.'), {code:'DELIVERY_SOURCE_INVALID'})
}

export async function readDeliverySource(args,ref,job,read,signal) {
  if (typeof args.html!=='string' || !args.html.startsWith('@source(')) return args
  if (!ref || args.html !== ref.token || ref.userId!==job?.userId || ref.sessionId!==job.sessionId || ref.turnId!==job.id
    || args.replace_artifact_id || args.files || args.assets?.length || args.asset_collection || signal?.aborted
    || !safeConfirmedFile(ref)) throw invalid()
  const r = await read({path:ref.target,userId:job.userId},{signal})
  if (signal?.aborted || !safeConfirmedFile(ref) || r?.ok!==true || r.executed===false || r.truncated || r._truncated || r.hasMore || r.binary || r.largeFileSlice
    || r.dryRun || r.dry_run || r.denied || r.cancelled || r.interrupted || r.requiresUserVerification
    || !['grant','workspace','bypass'].includes(r.scope)
    || !r.absolutePath || key(r.absolutePath)!==key(ref.target) || r.sha256!==ref.sha || typeof r.content!=='string'
    || hash(r.content)!==ref.sha || /(?:attachment|gugo-asset):\/\//iu.test(r.content)) throw invalid()
  const issue=draftDiagnostic({name:tool},r.content,['source'],new Map([['source',r.content]]))
  if (issue) throw Object.assign(new Error('No page published. Check the syntax of the edited file at line '+(issue.error.match(/output line (\d+)/u)?.[1] || '1')+'.'),{code:'DELIVERY_SOURCE_SYNTAX'})
  return {...args,html:r.content}
}

// A replacement supersedes an earlier output, but all pages or declared files
// returned by the same successful publication belong to one ordered batch.
export function verifiedDeliveryIds(s, { requireUnique = false } = {}) {
  if (!s.requiresPersistedArtifact || !s.expectedArtifactTools.size) return []
  const latest = new Map()
  const candidates = []
  for (const id of s.artifactIds) {
    const source = s.artifactProvenance.get(id)
    if (!source?.verified) continue
    const tools = s.artifactContractToolsForProvenance(source)
    if (!tools.size) continue
    const group = source.deliveryBatchId || source.validation?.toolCallId || id
    for (const tool of tools) {
      if (requireUnique && latest.has(tool) && latest.get(tool) !== group) return []
      latest.set(tool, group)
    }
    candidates.push({ id, tools, group })
  }
  if (![...s.expectedArtifactTools].every(tool => latest.has(tool))) return []
  return candidates.filter(({ tools, group }) => [...tools].some(tool => latest.get(tool) === group))
    .map(({ id }) => id)
}

function repeatsLastGeneration(s, calls, ids) {
  const results = new Map()
  for (let index = s.convo.length - 1; index >= 0; index--) {
    const message = s.convo[index]
    if (message.role === 'system') {
      if (message.content?.startsWith?.(LIVE_STEERING_GUARD_MARKER)) return false
      continue
    }
    if (message.role === 'tool') {
      results.set(message.tool_call_id, message)
      continue
    }
    if (message.role !== 'assistant' || !message.tool_calls?.length) return false
    const previous = normalizeToolCalls(message.tool_calls, { toolSpecs: s.activeToolSpecs })
    // Selection can sit between generation and a replay. Never look past a
    // user message, a failed selection or any intervening tool execution.
    if (previous.every(call => call.name === 'set_deliverables'
      && parseToolResultMessage(results.get(call.id))?.ok === true)) {
      results.clear()
      continue
    }
    // A proposal for multiple copies cannot reuse a single old receipt twice.
    const matched = new Set()
    return calls.every(call => previous.some(prior => {
      if (matched.has(prior.id)) return false
      if (prior.name !== call.name || prior.parseError || !isDeepStrictEqual(prior.args, call.args)) return false
      const result = parseToolResultMessage(results.get(prior.id))
      if (result?.ok !== true || !ids.includes(result.artifactId)
        || s.artifactProvenance.get(result.artifactId)?.toolName !== call.name) return false
      matched.add(prior.id)
      return true
    }))
  }
  return false
}

// Some providers repeat a successful control call or replay the preceding
// generator batch instead of answering. Only a pure, unchanged replay can
// take the normal completion path; mixed calls and changed inputs must run.
export function repeatedDeliveryAnswer(s, calls) {
  if (!s.requiresPersistedArtifact || !calls.length || s.signal?.aborted) return ''
  const selection = calls.length === 1 && calls[0].name === 'set_deliverables'
  if (!selection && !calls.every(call => s.expectedArtifactTools.has(call.name))) return ''
  if (!s.deliveryContractReadyForSelection() || s.hasPendingTaskVerificationRepair()
    || calls.some(call => call.argumentRepair || validateToolCall(call, s.activeToolSpecs))) return ''
  const selected = s.hasCurrentDeliverableSelection()
  if (!selected && !s.needsDeliverableSelection()) return ''
  const ids = selected ? s.deliveryArtifactIds : verifiedDeliveryIds(s, { requireUnique: true })
  if (!ids.length) return ''
  if (selection) {
    if (!selected || !isDeepStrictEqual(calls[0].args.artifact_ids, ids)) return ''
  } else if (!repeatsLastGeneration(s, calls, ids)) return ''
  if (!s.selectDeliverables({ artifact_ids: ids }).ok) return ''
  return s.locale === 'zh' ? '已生成并验证 ' + ids.length + ' 个文件。'
    : ids.length === 1 ? 'One file was generated and verified.' : ids.length + ' files were generated and verified.'
}
