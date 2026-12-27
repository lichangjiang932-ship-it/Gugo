import { bindExistingFileEditScope } from '../adapters/existingFileEditScope.js'
import { TurnEngineError } from './turnResolutionRuntime.js'

export async function recoverTurnDirectory(deps, userId, payload) {
  const workspacePath = String(payload.workspacePath || '').trim() || null
  const projectDirectory = String(payload.projectDirectory || '').trim() || null
  const resolveDirectory = () => workspacePath
    ? deps.resolveProjectDirectory({ userId, workspacePath })
    : { workspacePath: null, projectDirectory, defaultOutputDirectory: projectDirectory }
  if (!payload.toolsConfig?.editExistingPaths) return resolveDirectory()
  try {
    if (!workspacePath || !payload.editExistingBinding) throw new Error('Missing start binding')
    const recovered = await resolveDirectory()
    const binding = bindExistingFileEditScope(recovered?.projectDirectory, payload.toolsConfig.editExistingPaths)
    if (binding.fingerprint !== payload.editExistingBinding) throw new Error('Changed start binding')
    return { ...recovered, editExistingBinding: binding }
  } catch {
    const error = new TurnEngineError('TURN_EDIT_SCOPE_DRIFT', 'The original workspace or listed files could not be verified. This turn was not resumed.', 409)
    error.retryable = false
    error.unsafeToReplay = true
    throw error
  }
}
/** Project the recovered host bindings as one scheduling context. */
export function resumedTurnDirectoryContext(recoveredDirectory) {
  return {
    editExistingBinding: recoveredDirectory?.editExistingBinding,
    workspacePath: recoveredDirectory?.workspacePath || null,
    projectDirectory: recoveredDirectory?.projectDirectory || null,
    defaultOutputDirectory: recoveredDirectory?.defaultOutputDirectory
      || recoveredDirectory?.projectDirectory || null,
  }
}
