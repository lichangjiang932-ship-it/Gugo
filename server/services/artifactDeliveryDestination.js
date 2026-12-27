import fs from 'node:fs'
import path from 'node:path'
import { getArtifactDir } from './artifactStorage.js'
import { requestedArtifactOutputDirective } from './artifactOutputDirective.js'
import { getProjectDirectory, getScopedSelectedProjectDirectory } from './localFileAccessService.js'
import { realPath, resolveTarget, samePath } from './localFileAccessPathPolicy.js'
import { isInside } from './localFileGrantIdentity.js'

function destinationIdentity(target) {
  const resolved = resolveTarget(target, { allowMissing: true })
  return resolved.canonicalPath || resolved.fullPath
}

function insideManagedCache(directory) {
  return isInside(destinationIdentity(getArtifactDir()), directory)
}

function assertDeliveryDirectory(condition, message) {
  if (condition) return
  throw Object.assign(new Error(message), {
    code: 'ARTIFACT_DELIVERY_PATH_INVALID',
    retryable: false,
  })
}

/** Validate canonical ancestry before directory creation and again after it. */
export function checkedArtifactDeliveryDirectory(directory, {
  projectDeliveryRoot = null, rejectManagedCache = false,
} = {}) {
  if (!projectDeliveryRoot && !rejectManagedCache) return directory
  const canonical = destinationIdentity(directory)
  if (projectDeliveryRoot) {
    const root = realPath(projectDeliveryRoot)
    assertDeliveryDirectory(samePath(root, projectDeliveryRoot) && fs.statSync(root).isDirectory(),
      'The selected project directory changed or is no longer available.')
    assertDeliveryDirectory(isInside(root, canonical), 'The artifact output directory escapes the selected project.')
  }
  assertDeliveryDirectory(!rejectManagedCache || !insideManagedCache(canonical),
    'The managed artifact cache is not a user delivery directory.')
  return canonical
}

/** A user destination is authority; a model-supplied directory is only a hint.
 * Preserve explicitly requested authorized targets and configured/CLI defaults.
 * New files in a selected project can go to a nested authorized directory,
 * never to a sibling, traversal target, symlink escape, or the internal cache.
 */
export function selectArtifactDeliveryDestination({ prompt = '', args = {}, userId } = {}) {
  const requested = requestedArtifactOutputDirective(prompt)
  const root = getScopedSelectedProjectDirectory({ userId })
  const hint = String(args?.output_directory || args?._outputDirectory || '').trim()
  const base = {
    projectDeliveryRequired: Boolean(root),
    projectDeliveryRoot: root,
    rejectManagedCache: true,
  }
  if (requested.hasDirective) {
    return requested.directory
      ? { ...base, projectDeliveryRoot: null, rejectManagedCache: false, outputDirectory: requested.directory }
      : { ...base, outputDirectory: '' }
  }
  if (!hint) return { ...base, outputDirectory: '' }
  try {
    const canonical = destinationIdentity(path.resolve(root || getProjectDirectory({ userId }), hint))
    if (insideManagedCache(canonical) || (root && !isInside(root, canonical))) {
      return { ...base, outputDirectory: '', adjusted: true }
    }
    // The normal authorizer still checks this canonicalized project target.
    return { ...base, outputDirectory: root ? canonical : hint }
  } catch {
    // A model hint must not redirect or break a selected project's delivery.
    // For unscoped callers preserve the existing authorized-path error.
    return { ...base, outputDirectory: root ? '' : hint, adjusted: Boolean(root) }
  }
}
