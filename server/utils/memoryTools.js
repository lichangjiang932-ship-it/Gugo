/**
 * 记忆写入工具 —— 让模型能自己记住跨会话有用的事实。
 *
 * 背景:记忆注入(selectActiveMemoriesForInjection)一直是通的,但**没人写**——
 * 只有 Memory 管理页能手动加。于是模型在同一个上下文里也像没有记忆:
 * 你告诉它「项目在 /path/to/money」「这个项目用 Python + FastAPI」,
 * 下一轮它照样不知道。Claude Code / Codex 都有这个能力。
 *
 * 设计取舍:
 *   - 只允许写 memoryStore 已有的 4 种 type,不新增 schema
 *   - 强制 userId,不跨用户
 *   - 幂等:同 title 覆盖而不是堆重复条目(按标题精确比对,不能用 slug ——
 *     slug 会把中文剥光,不同标题会归一成同一个值互相覆盖)
 *   - 不做删除 —— 删记忆是用户的事,模型不该有这个权限
 */
import { findExactMemory, upsertMemory, withMemoryMatchTransaction } from '../services/memoryStore.js'
import { getScopedTurnProjectDirectory } from '../services/localFileAccessService.js'
import { ALLOWED_TYPES, MAX_BODY, MAX_TITLE, MEMORY_ERROR_CODES, MEMORY_TOOL_SPECS } from './memoryToolSpecs.js'

export { MEMORY_TOOL_SPECS }


export function dispatchMemoryTool(name, args = {}, { userId = null, sessionId = null, agentId = null } = {}) {
  if (name !== 'remember') throw new Error(`unknown memory tool: ${name}`)
  if (!userId) return { ok: false, error: '未登录,无法写入记忆' }

  const type = String(args?.type || '').trim()
  const title = String(args?.title || '').trim().slice(0, MAX_TITLE)
  const body = String(args?.body || '').trim().slice(0, MAX_BODY)

  if (!ALLOWED_TYPES.includes(type)) {
    return { ok: false, error: `type 必须是 ${ALLOWED_TYPES.join(' / ')} 之一` }
  }
  if (!title) return { ok: false, error: 'title 不能为空' }
  if (!body) return { ok: false, error: 'body 不能为空' }

  try {
    return withMemoryMatchTransaction({ userId, agentId, type }, () => {
      // Deduplicate by host scope, type and exact title, never by a display link.
      // Legacy slugs may collide and another agent's memory is a different record.
      const scopedWorkspace = type === 'project' ? getScopedTurnProjectDirectory({ userId }) : null
      const existing = findExactMemory({ userId, agentId, type, title, workspace: scopedWorkspace, mode: 'exact_title' })
      const existingId = existing?.id
      const frontmatter = scopedWorkspace
        ? { ...(existing?.frontmatter || {}), workspace: scopedWorkspace }
        : existing?.frontmatter
      const memory = upsertMemory({
        id: existingId || undefined,
        userId,
        type,
        title,
        body,
        agentId: agentId || null,
        ...(frontmatter ? { frontmatter } : {}),
        sourceSessionId: sessionId || null,
    })
    return {
      ok: true,
      id: memory.id,
      updated: !!existingId,
      summary: `${existingId ? '已更新' : '已记住'}:${title}`,
    }
    })
  } catch (err) {
    return { ok: false, error: err?.message || String(err),
      ...(err instanceof Error && MEMORY_ERROR_CODES.has(err.code)
        ? { code: err.code, retryable: err.retryable === true } : {}),
    }
  }
}
