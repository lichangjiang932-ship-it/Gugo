import path from 'node:path'
import { resolveInWorkspace } from './workspaceRelativePath.js'
import { COMMAND_OUTPUT_TOOL_NAMES } from './artifactToolPolicy.js'

export function localArtifactCandidates(call, result) {
  if (['write_file', 'file_download', 'browser_download'].includes(call?.name)) return [{ path: result?.path || call?.args?.path, scope: result?.scope }]
  if (call?.name === 'image_transform') return [{ path: result?.path || call?.args?.output_path, scope: result?.scope }]
  if (call?.name === 'media_transform') return [{ path: result?.path || result?.output_path || call?.args?.output_path, scope: result?.scope }]
  if (call?.name === 'pdf_transform') return (Array.isArray(result?.outputs) ? result.outputs : []).map((output) => ({ path: output?.path, scope: output?.scope }))
  if (call?.name === 'archive_create') return [{ path: result?.output || call?.args?.output, scope: result?.scope }]
  if (!COMMAND_OUTPUT_TOOL_NAMES.has(call?.name)) return []
  return (Array.isArray(result?.verifiedOutputs) ? result.verifiedOutputs : []).filter((output) => output?.type === 'file')
}

export function resolveLocalArtifactSource(candidate, call, result) {
  const reported = String(candidate?.path || '').trim()
  const declared = String(candidate?.declaredPath || '').trim()
  if (reported && path.isAbsolute(reported)) return reported
  if (candidate?.scope === 'workspace' && reported) return resolveInWorkspace(reported)
  if (declared && path.isAbsolute(declared)) return declared
  const cwd = String(result?.cwd || call?.args?.cwd || '').trim()
  return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, declared || reported) : resolveInWorkspace(reported || declared)
}

export function localArtifactPublicationKey({ call, job, step, candidateIndex = 0, toolCallId = '' } = {}) {
  const ownerId = String(job?.userId || '').trim()
  const callId = String(toolCallId || call?.id || '').trim()
  const jobId = String(job?.id || '').trim()
  if (!ownerId || !callId || !jobId) return ''
  const index = Math.max(0, Math.floor(Number(candidateIndex) || 0))
  if (job?.origin === 'chat') {
    const sessionId = String(job?.sessionId || '').trim()
    return sessionId ? JSON.stringify(['local-tool-artifact-v1', ownerId, 'turn', sessionId, jobId, callId, index]) : ''
  }
  const stepId = String(step?.id || '').trim()
  return stepId ? JSON.stringify(['local-tool-artifact-v1', ownerId, 'job', jobId, stepId, callId, index]) : ''
}
