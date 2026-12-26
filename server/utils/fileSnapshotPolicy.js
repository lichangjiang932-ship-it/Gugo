// @ts-check
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from './toolSchemaMetadata.js'

export const SNAPSHOT_TOOL_NAMES = new Set(BUILTIN_FILE_EDIT_TOOL_NAMES)

/**
 * @param {{name: string, args?: {dry_run?: boolean}, job?: {id?: string, sessionId?: string}, toolCallId?: string}} input
 */
export function shouldRecordFileSnapshot({ name, args, job, toolCallId }) {
  return Boolean(job?.sessionId && job.id && toolCallId && SNAPSHOT_TOOL_NAMES.has(name) && args?.dry_run !== true)
}
