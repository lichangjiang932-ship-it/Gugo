/**
 * Plan-Act-Reflect 思维型工具(M3)。
 *
 * 已有基建:
 *   - manage_todos    → Plan 阶段(模型自己维护 todo 清单)
 *   - 各种工具调用    → Act 阶段
 *
 * 缺口:
 *   - 没有 Reflect 阶段 → 模型堆工具调用不复盘,容易走错路也不知道
 *   - 没有 Clarification → 模型遇阻只能瞎猜或编造,而不是停下问用户
 *
 * 本模块新增两个工具(纯输出型,无副作用):
 *   - reflect(observation, what_worked?, what_didnt?, next_step, confidence)
 *     模型在每步关键决策后调一次,产出结构化反思事件,
 *     前端 UI 可单独渲染(SubagentCard 风格),也进 tool_audit 可审计
 *   - request_clarification(question, why, blocker_kind)
 *     模型遇到歧义/缺信息/权限不足时,显式问用户而非编造
 *     调用后服务端停止当轮 toolsLoop,事件丢给前端,等用户回复继续
 *
 * 与 manage_todos 配合的推荐 system prompt 提示:
 *   "面对多步任务:先 manage_todos 拆分 → 每步动手前简短 reflect 复盘
 *    上一步的事实/收获/下一步预期 → 遇到无法独立判断的歧义,调
 *    request_clarification 问清楚再继续,不要编造。"
 *
 * 设计权衡:
 *   - 全部纯函数式,不写 DB(避免给 jobRuntime 增依赖);
 *     副作用(写 event、暂停 loop)由 caller 解读返回值实现
 *   - reflect 返回 { ok, accepted } 仅作 ack,让模型知道收到了
 *   - request_clarification 返回 { ok, paused: true, question },
 *     caller(toolsLoop)看到 paused → 立刻 break 出循环,把 question
 *     推到 SSE 上让前端弹"用户输入框"
 */

import { sanitizeSuggestedDirectoryPath } from '../../shared/suggestedDirectoryPath.js'
import {
  findAuthorizedDirectoryGrant,
  isExistingLocalDirectory,
  resolveDirectoryRequestPath,
} from '../services/localFileAccessService.js'

const MAX_TEXT = 4000
import { AGENTIC_TOOL_SPECS, VALID_BLOCKER_KINDS, VALID_CONFIDENCE, VALID_DIRECTORY_ACCESS_MODES } from './agenticToolSpecs.js'

export { AGENTIC_TOOL_SPECS, VALID_BLOCKER_KINDS, VALID_CONFIDENCE, VALID_DIRECTORY_ACCESS_MODES }

const MAX_SHORT = 600

function badReq(msg, status = 400) {
  const err = new Error(msg)
  err.statusCode = status
  return err
}

function clampStr(v, max) {
  if (typeof v !== 'string') return ''
  return v.length > max ? v.slice(0, max) : v
}

export function reflectTool({
  observation,
  what_worked = null,
  what_didnt = null,
  next_step,
  confidence = 'medium',
} = {}) {
  if (typeof observation !== 'string' || !observation.trim()) {
    throw badReq('observation 必填:简述刚才动作的事实结果')
  }
  if (typeof next_step !== 'string' || !next_step.trim()) {
    throw badReq('next_step 必填:写下下一步要做什么(或 "done" 表示任务完成)')
  }
  if (!VALID_CONFIDENCE.includes(confidence)) {
    throw badReq(`confidence 必须是 ${VALID_CONFIDENCE.join('/')}`)
  }
  const reflection = {
    observation: clampStr(observation, MAX_TEXT).trim(),
    what_worked: what_worked ? clampStr(what_worked, MAX_SHORT).trim() : null,
    what_didnt: what_didnt ? clampStr(what_didnt, MAX_SHORT).trim() : null,
    next_step: clampStr(next_step, MAX_SHORT).trim(),
    confidence,
    is_done: /^\s*done\s*$/i.test(next_step),
    timestamp: Date.now(),
  }
  return { ok: true, accepted: true, reflection }
}

export function requestClarificationTool({
  question,
  why = null,
  blocker_kind = 'missing_info',
  options = null,
} = {}) {
  if (typeof question !== 'string' || !question.trim()) {
    throw badReq('question 必填:写下你需要用户回答的具体问题')
  }
  if (!VALID_BLOCKER_KINDS.includes(blocker_kind)) {
    throw badReq(`blocker_kind 必须是 ${VALID_BLOCKER_KINDS.join('/')}`)
  }
  let normalizedOptions = null
  if (Array.isArray(options)) {
    normalizedOptions = options
      .map((option) => {
        if (typeof option === 'string' && option.trim()) return clampStr(option, 200).trim()
        if (option && typeof option === 'object' && typeof option.label === 'string' && option.label.trim()) {
          const label = clampStr(option.label, 120).trim()
          const desc = typeof option.description === 'string' && option.description.trim()
            ? clampStr(option.description, 160).trim()
            : ''
          const prefix = option.recommended === true ? '(Recommended) ' : ''
          return clampStr(desc ? `${prefix}${label} — ${desc}` : `${prefix}${label}`, 240)
        }
        return ''
      })
      .filter(Boolean)
      .slice(0, 8)
    if (normalizedOptions.length === 0) normalizedOptions = null
  }
  return {
    ok: true,
    paused: true, // ★ 关键标志:toolsLoop 看到 paused → 中断
    clarification: {
      question: clampStr(question, MAX_TEXT).trim(),
      why: why ? clampStr(why, MAX_SHORT).trim() : null,
      blocker_kind,
      options: normalizedOptions,
      timestamp: Date.now(),
    },
  }
}

export function requestDirectoryTool({
  purpose,
  access_mode = 'read_only',
  suggested_path = null,
} = {}, {
  userId = null,
  resolveDirectoryGrant = findAuthorizedDirectoryGrant,
  resolveDirectoryPath = resolveDirectoryRequestPath,
  directoryPathExists = isExistingLocalDirectory,
} = {}) {
  if (typeof purpose !== 'string' || !purpose.trim()) {
    throw badReq('purpose 必填:说明为什么需要用户授权目录')
  }
  if (!VALID_DIRECTORY_ACCESS_MODES.includes(access_mode)) {
    throw badReq(`access_mode 必须是 ${VALID_DIRECTORY_ACCESS_MODES.join('/')}`)
  }
  const normalizedPurpose = clampStr(purpose, MAX_SHORT).trim()
  const rawSuggestedPath = suggested_path ? clampStr(suggested_path, MAX_SHORT).trim() : ''
  const sanitizedSuggestedPath = sanitizeSuggestedDirectoryPath(rawSuggestedPath, {
    pathExists: directoryPathExists,
  }) || null
  let suggestedPath = sanitizedSuggestedPath
  if (userId && typeof resolveDirectoryPath === 'function') {
    try {
      suggestedPath = resolveDirectoryPath({ userId, rawPath: sanitizedSuggestedPath || '' })
    } catch {
      // Keep the sanitized hint if the default/project path cannot be resolved.
    }
  }
  if (userId && suggestedPath && typeof resolveDirectoryGrant === 'function') {
    let existingGrant = null
    try {
      existingGrant = resolveDirectoryGrant({
        userId,
        rawPath: suggestedPath,
        accessMode: access_mode,
      })
    } catch {
      // Authorization lookup failures fail closed by keeping the pause flow.
    }
    if (existingGrant) {
      return {
        ok: true,
        paused: false,
        already_authorized: true,
        authorization: {
          path: existingGrant.path,
          resource_type: 'directory',
          access_mode: existingGrant.accessMode,
        },
        message: `Directory access is already authorized for ${existingGrant.path}. Continue the original task without requesting authorization again.`,
      }
    }
  }
  return {
    ok: true,
    paused: true,
    clarification: {
      question: 'Please choose and authorize a directory so this task can continue.',
      why: normalizedPurpose,
      blocker_kind: 'permission',
      request_type: 'directory',
      access_mode,
      suggested_path: suggestedPath || null,
      purpose: normalizedPurpose,
      timestamp: Date.now(),
    },
  }
}

export function sleepUntilTool({ wake_at, reason = null } = {}, { now = Date.now() } = {}) {
  const wakeAt = typeof wake_at === 'number' ? wake_at : Date.parse(String(wake_at || ''))
  if (!Number.isFinite(wakeAt)) throw badReq('wake_at must be a valid ISO date or Unix millisecond timestamp')
  if (wakeAt <= now) throw badReq('wake_at must be in the future')
  if (wakeAt - now > 366 * 24 * 60 * 60 * 1000) throw badReq('wake_at must be within 366 days')
  return {
    ok: true,
    paused: true,
    clarification: {
      question: `Sleeping until ${new Date(wakeAt).toISOString()}`,
      why: reason ? clampStr(reason, MAX_SHORT).trim() : null,
      blocker_kind: 'scheduled_wake',
      options: null,
      wakeAt,
      timestamp: now,
    },
  }
}

export async function dispatchAgenticTool(name, args, context = {}) {
  switch (name) {
    case 'reflect': return reflectTool(args || {})
    case 'request_clarification': return requestClarificationTool(args || {})
    case 'request_directory': return requestDirectoryTool(args || {}, context)
    case 'sleep_until': return sleepUntilTool(args || {})
    default: throw new Error(`unknown agentic tool: ${name}`)
  }
}

export { isLoopPauseResult } from './agenticToolSpecs.js'
