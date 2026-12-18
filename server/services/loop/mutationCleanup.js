import { temporaryHtmlPath } from './existingHtmlDelivery.js'
import { normalizeMutationTarget, targetIsWithinDirectory, targetsMatch } from './heuristics/mutationClassification.js'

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
