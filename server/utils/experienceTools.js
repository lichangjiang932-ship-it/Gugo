import { recordExperience } from '../services/experienceRecorder.js'
import { EXPERIENCE_TOOL_NAMES, EXPERIENCE_TOOL_SPECS } from './experienceToolSpecs.js'

export { EXPERIENCE_TOOL_NAMES, EXPERIENCE_TOOL_SPECS }

/**
 * `record_experience` —— 把一次"踩坑 → 解决"写进工作区的经验日志。
 *
 * 与 `remember` 的分工是刻意的,两者都必要:
 *   - `remember` 存**事实**(项目路径、技术栈、用户偏好),回答"这个项目是什么样";
 *   - `record_experience` 存**经过**(目标、卡在哪、怎么解的),回答"这类事该怎么办"。
 * 事实可以随时问用户,经过只有亲自做过的人才知道——所以经过必须当场记,事后补不出来。
 *
 * 这是一个 append-only 的本地文件写入:`<workspace>/.agent/experience.md`。它只增不改,
 * 抽象化之后条目转入 `experience.archive.md`,用户随时可以直接打开改或删。
 */
export async function dispatchExperienceTool(
  name,
  args = {},
  { userId = null, sessionId = null, workspaceRoot = '', now = Date.now() } = {},
) {
  if (!EXPERIENCE_TOOL_NAMES.includes(name)) throw new Error(`unknown experience tool: ${name}`)
  const result = await recordExperience({
    userId,
    workspaceRoot,
    now,
    // The session id is a real, checkable pointer even when the caller supplied
    // no evidence of its own, so it is appended rather than replacing theirs.
    episode: { ...(args || {}), evidence: [String(args?.evidence || '').trim(), sessionId].filter(Boolean).join(';') },
  })
  if (!result.ok) return { ok: false, code: result.code, error: result.error }
  return {
    ok: true,
    id: result.entry.id,
    topic: result.entry.topic,
    pendingExperienceCount: result.pendingCount,
    journalPath: result.journalPath,
    summary: `已记录经验 ${result.entry.id}（待抽象 ${result.pendingCount} 条）`,
    ...(result.problems ? { problems: result.problems } : {}),
  }
}
