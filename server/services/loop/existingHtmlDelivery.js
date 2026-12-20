import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { normalizeMutationTarget, targetIsWithinDirectory, targetsMatch } from './heuristics/mutationClassification.js'

// A read is evidence for a *question*, never permission to publish. This
// volatile map contains only fingerprints from the current builtin executor;
// compacted model messages and prior turns cannot create a candidate.
const observations = new WeakMap()
const sha256 = value => createHash('sha256').update(value).digest('hex')
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
export const temporaryHtmlPath = value =>
  /(?:^|[\\/])[_.]|(?:^|[.\\/_-])(?:preview|tmp|temp|debug|inspect|test|audit|contact|sheet|screenshot|thumbnail)(?:[.\\/_-]|$)/iu.test(value)
const safeName = value => typeof value === 'string'
  && /^[\p{L}\p{N}][\p{L}\p{N}_. ()（）·-]{0,110}\.html?$/iu.test(value)
  && !temporaryHtmlPath(value)
const key = file => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file)
const limit = 5 * 1024 * 1024
const prefixLength = 256
const enabled = s => s.job?.origin === 'chat' && s.job.id && s.job.userId && s.job.sessionId
  && typeof s.taskWork === 'object' && s.taskWork && s.requiresPersistedArtifact && s.localArtifactPublicationAllowed
  && s.expectedArtifactTools?.size === 1 && s.expectedArtifactTools.has('create_html_app')
  && s.stepArtifactTools?.has('create_html_app') && !s.hasRequiredArtifacts?.()
  && !s.appliedSteeringIds?.size && !s.explicitReadOnlyConstraint && !s.explicitToolFree
  && s.approvalMode !== 'plan' && !s.toolsConfig?.editExistingPaths && s.artifactDelivery?.target === 'standalone'
  && s.artifactRevisionMode !== 'replace_original' && !s.hasManagedAttachments
  && !!(s.activeArtifactContractText || s.artifactAuthorizationText)
  && !s.signal?.aborted && !!s.verificationProjectDirectory && path.isAbsolute(s.verificationProjectDirectory)

function boundGoal(s) {
  return sha256(JSON.stringify([s.job.userId, s.job.sessionId, s.job.id,
    key(s.verificationProjectDirectory), s.activeArtifactContractText || s.artifactAuthorizationText]))
}

function sameProjectFile(root, name, target, size) {
  if (!safeName(name) || !path.isAbsolute(root) || !path.isAbsolute(target)
    || key(path.join(root, name)) !== key(target) || size <= 0 || size > limit || !Number.isSafeInteger(size)) return false
  try {
    const stat = fs.lstatSync(target)
    return stat.isFile() && stat.nlink === 1 && stat.size === size
      && key(fs.realpathSync.native(root)) === key(root)
      && key(fs.realpathSync.native(target)) === key(target)
  } catch { return false }
}

export function canForceHtmlSource(s, source) {
  if (!source?.target) return false
  if (source.existing) return safeConfirmedFile(source)
  try {
    const size = fs.lstatSync(source.target).size
    return sameProjectFile(s.verificationProjectDirectory, path.basename(source.target), source.target, size)
  } catch { return false }
}

export function observeExistingHtml(s, args, r) {
  if (!enabled(s) || s.restoredState?.completionGuards?.existingHtmlDecision
    || !r || r.ok !== true || r.executed === false || r.denied || r.dryRun || r.dry_run || r.cancelled
    || r.binary || r.largeFileSlice || r.truncated || r._truncated || r.interrupted || r.requiresUserVerification
    || !['grant', 'workspace', 'bypass'].includes(r.scope) || !validDigest(r.sha256)
    || typeof r.absolutePath !== 'string' || typeof args?.path !== 'string' || typeof r.content !== 'string') return
  const root = s.verificationProjectDirectory
  const name = path.basename(r.absolutePath)
  if (!safeName(name) || key(path.resolve(root, args.path)) !== key(r.absolutePath)
    || !sameProjectFile(root, name, r.absolutePath, r.size)) return
  const previous = observations.get(s.taskWork)
  if (previous === null) return
  if (previous && (previous.name !== name || previous.sha !== r.sha256 || previous.goal !== boundGoal(s))) {
    observations.set(s.taskWork, null)
    return
  }
  const prefix = !r.offset && r.content.length >= prefixLength && /^\s*(?:<!doctype\s+html\b|<html\b)/iu.test(r.content)
    ? sha256(r.content.slice(0, prefixLength)) : previous?.prefix
  observations.set(s.taskWork, {
    name, sha: r.sha256, size: r.size, goal: boundGoal(s), prefix, reads: (previous?.reads || 0) + 1,
  })
}

function prompt(name, locale) {
  return locale === 'zh'
    ? '项目中已有 ' + name + '，但它不是本轮新建的文件，还没有作为下载件交付。要把这个版本的完整内容作为本次交付文件，请回复“交付 ' + name + '”；要另做一份，请回复“重新生成”。'
    : 'The project already contains ' + name + '. It was not created this turn or attached for download. To deliver the complete existing file, reply “Publish ' + name + '”. For a new file, reply “Generate new”.'
}

// Intervene only at a handoff or when the agent is actually retyping the
// existing document. Reading an unrelated example should never pause a task.
export function existingHtmlOffer(s, { answer, calls } = {}) {
  const entry = observations.get(s.taskWork)
  if (!entry?.prefix || entry.reads < 2 || !enabled(s) || entry.goal !== boundGoal(s)
    || s.restoredState?.completionGuards?.existingHtmlDecision
    || Object.keys(s.mutationContentBinding?.serialize?.() || {}).some(p => /\.html?$/iu.test(p) && !temporaryHtmlPath(path.basename(p)))
    || !sameProjectFile(s.verificationProjectDirectory, entry.name, path.join(s.verificationProjectDirectory, entry.name), entry.size)) return null
  const copying = calls?.some(call => call.name === 'draft_text' && call.checkpointStatus === 'completed'
    && call.checkpointResult?.ok === true && typeof call.args?.text === 'string'
    && sha256(call.args.text.slice(0, prefixLength)) === entry.prefix)
  const handoff = typeof answer === 'string' && answer.includes(entry.name)
    && !/(?:未|无法|不能|不要|没有)(?:完成|交付|下载|生成)|\b(?:not|cannot|unable to)\s+(?:yet\s+)?(?:ready|complete|deliver|download|attach)/iu.test(answer)
    && /交付|下载|附件|成品|已生成|已完成|已保存|\b(?:ready|delivered|download|attached|created|saved)\b/iu.test(answer)
  if (!copying && !handoff) return null
  const { name, sha, size, goal, prefix } = entry
  return { name, sha, size, goal, prefix, question: prompt(name, s.locale) }
}

// Called only by the host after its latest-pause / owner / turn checks. Do not
// parse a transcript, model text, generic "yes", or partial name into consent.
export function existingHtmlResolution(state, context) {
  const offer = state?.final?.existingHtmlOffer
  const resolution = context?.resolution
  if (!offer || state.final.paused !== true || !safeName(offer.name) || !validDigest(offer.sha)
    || !validDigest(offer.goal) || !validDigest(offer.prefix) || !Number.isSafeInteger(context.pausedSequence)
    || context.pausedSequence < 1 || context.pausedSequence !== resolution?.paused_sequence
    || resolution.type !== 'clarification_response' || state.final.clarification?.question !== offer.question
    || ![prompt(offer.name, 'zh'), prompt(offer.name, 'en')].includes(offer.question)) return null
  const response = typeof resolution.response === 'string' ? resolution.response.trim() : ''
  const approved = response === '交付 ' + offer.name || response === 'Publish ' + offer.name
  return { name: offer.name, size: offer.size, sha: offer.sha, goal: offer.goal,
    pausedSequence: context.pausedSequence, prefix: offer.prefix, approved }
}

export function confirmedHtmlSource(s) {
  const decision = s.restoredState?.completionGuards?.existingHtmlDecision
  if (!decision || decision.approved !== true || !Number.isSafeInteger(decision.pausedSequence)
    || decision.pausedSequence < 1 || !validDigest(decision.sha) || !safeName(decision.name)
    || !enabled(s) || decision.goal !== boundGoal(s)) return null
  const root = s.verificationProjectDirectory
  const target = path.join(root, decision.name)
  return sameProjectFile(root, decision.name, target, decision.size)
    ? { target, sha: decision.sha, existing: true, root, size: decision.size } : null
}

export function safeConfirmedFile(ref) {
  if (!ref?.existing) return true
  return typeof ref.root === 'string' && typeof ref.target === 'string'
    && sameProjectFile(ref.root, path.basename(ref.target), ref.target, ref.size)
}

export function blockedExistingCopy(s, tool, args) {
  const decision = s.restoredState?.completionGuards?.existingHtmlDecision
  if (!decision || !['draft_text', 'create_html_app'].includes(tool)) return null
  const copying = tool === 'draft_text'
    ? typeof args?.text === 'string' && sha256(args.text.slice(0, prefixLength)) === decision.prefix
    : typeof args?.html === 'string' && sha256(args.html) === decision.sha
  if (!copying) return null
  return {
    ok: false, executed: false, code: 'EXISTING_HTML_COPY_BLOCKED',
    error: decision.approved
      ? 'Do not retype the old page. Publish only the host-provided reference after validation, or report the specific blocker.'
      : 'Do not reuse the previous HTML. Create a fresh independent document with create_html_app.',
  }
}

export function isRequiredRequestedTarget(s, target) {
  const contract = s.requestedMutationContract?.snapshot?.()
  const required = [
    ...(contract?.required || []), ...(contract?.protectedPaths || []),
    ...(s.exactWorkspaceTargetPaths || []),
  ]
  const scope = s.executionScope || { projectDirectory: s.verificationProjectDirectory }
  return required.some(candidate => targetsMatch(target, candidate, scope))
}

export function matchesCleanupHint(target, hint, scope) {
  const file = normalizeMutationTarget(target)
  const name = file.split('/').at(-1)
  if (!file || !hint) return false
  const hintedName = hint.split('/').at(-1)
  // A deleted main page or source file still needs repair. Consider only
  // temporary outputs and scratch directories, never a whole project.
  const scratchName = /^(?:_|[.-]?(?:tmp|temp|scratch|verify|probe|render|inspect)(?:[_.-]|$))/iu
  if (targetIsWithinDirectory(file, hint, scope)) {
    return scratchName.test(hintedName) && !targetsMatch(hint, scope?.projectDirectory, scope)
  }
  if (!scratchName.test(name) && !(/\.html?$/iu.test(name) && temporaryHtmlPath(name))) return false
  if (hint.includes('*')) {
    const [prefix, suffix] = hintedName.split('*')
    const middle = name.slice(prefix.length, name.length - suffix.length)
    return targetsMatch(file, hint.replace('*', () => middle), scope)
  }
  return targetsMatch(file, hint, scope)
}

export function canVerifyCleanup(s, target) {
  if (isRequiredRequestedTarget(s, target)) return false
  if (!/\.html?$/iu.test(target)) return true
  if (s.deliveredArtifactTools?.has('create_html_app')) return true
  // Even a page called preview.html can be the only deliverable.
  return [...(s.localHtmlDeliveryTargets || [])].some(page =>
    !targetsMatch(target, page, s.executionScope) && !temporaryHtmlPath(normalizeMutationTarget(page).split('/').at(-1)))
}

export function forgetVerifiedCleanup(s, target) {
  for (const paths of [s.pendingMutationTargets, s.pendingCleanupTargets, s.localHtmlDeliveryTargets, s.localHtmlReadSources]) {
    for (const candidate of paths?.keys() || []) {
      if (!targetsMatch(candidate, target, s.executionScope)) continue
      paths.delete(candidate)
      s.mutationContentBinding?.forget(candidate)
    }
  }
}
