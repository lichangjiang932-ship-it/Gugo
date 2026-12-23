import { existingFileEditToolAllowed } from '../../../../shared/existingFileEditScope.js'
import { currentExistingFileEditBinding, existingEditDenied } from '../../../core/existingFileEditPolicy.js'
import { getBoundRuntimeTool } from '../../../core/runtimeCapabilityState.js'
import { getDynamicTool } from '../../../utils/toolSchemaCatalog.js'
import { beginScopedVersionRead, exposeScopedReadReference, invalidateScopedReadTarget, resolveScopedReadReference, usesScopedReadReference } from '../steering.js'

async function scopedFileToolDenial({ name, args, job, dynamicToolRegistrationId, dispatchHooks }) {
  // Builtin entries in the production registry are schema-only. An exec
  // binding is an implementation; it cannot inherit builtin file authority.
  const boundTool = getBoundRuntimeTool(name)
  if (!currentExistingFileEditBinding() || !existingFileEditToolAllowed(name)
    || dynamicToolRegistrationId || typeof boundTool?.exec === 'function'
    || getDynamicTool(name, { userId: job?.userId || null })) return existingEditDenied()

  return checkBlockingPolicy({ name, args, job, dispatchHooks })
}

async function checkBlockingPolicy({ name, args, job, dispatchHooks }) {
  // Scoped dispatch evaluates the blocking matcher but never runs a hook.
  if (!job?.userId) return null
  if (typeof dispatchHooks !== 'function') {
    return {
      ...existingEditDenied(),
      code: 'HOOK_DISPATCH_UNAVAILABLE',
      error: 'Hook dispatch is unavailable for scoped file authorization.',
    }
  }
  const hook = await dispatchHooks({ userId: job.userId, event: 'pre_tool_use', tool: name, args })
  return hook?.allow ? null : { ...existingEditDenied(), code: hook?.code, error: hook?.reason }
}

function invalidReadReference() {
  return {
    ok: false, code: 'FS_READ_REFERENCE_INVALID', executed: false, retryable: true,
    error: 'This read reference does not identify a usable read of the approved file in this execution. Read that file again and use its version_ref or sha256 as expected_sha256.',
  }
}

export async function executeScopedFileTool(context, dispatch, unhandled) {
  const dispatchHooks = context.toolDispatch?.dispatchHooks
  const denied = await scopedFileToolDenial({ ...context, dispatchHooks })
  if (denied) return denied
  const { name, args } = context
  let effective = context
  const hasReference = usesScopedReadReference(args?.expected_sha256)
  if (name === 'edit_file' && (hasReference || context.scopedReadReferenceRequired === true)) {
    // Authorize and ledger the proposed reference, then resolve only the final
    // approved path. Passing through a rewrite cannot drop the version lock.
    const lock = { targetPath: args?.path, reference: args?.expected_sha256 }
    const sha256 = hasReference && args.expectedSha256 === undefined ? resolveScopedReadReference(lock) : null
    if (!sha256) return invalidReadReference()
    effective = { ...context, args: { ...args, expected_sha256: sha256 } }
    const convertedDenial = await checkBlockingPolicy({ ...effective, dispatchHooks })
    if (convertedDenial) return convertedDenial
    if (resolveScopedReadReference(lock) !== sha256) return invalidReadReference()
  }
  if (context.signal?.aborted) return {
    ok: false, code: 'cancelled', cancelled: true, retryable: false, executed: false, error: 'The file tool was cancelled before dispatch.',
  }
  let ticket = null
  // Failed path resolution may invalidate this target, never a parallel sibling.
  if (name === 'read_file' || name === 'edit_file') invalidateScopedReadTarget(args?.path)
  if (name === 'read_file') {
    effective = { ...effective, onResolvedReadTarget: absolute => {
      if (typeof absolute === 'string') ticket = beginScopedVersionRead(absolute)
    } }
  }
  try {
    const result = await dispatch(effective)
    if (result === unhandled) return existingEditDenied()
    return ticket ? exposeScopedReadReference(result, ticket) : result
  } finally {
    // Do not preserve a read that raced the actual mutation attempt.
    if (name === 'edit_file') invalidateScopedReadTarget(args?.path)
  }
}
