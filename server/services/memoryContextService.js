import { projectWorkspaceKey } from '../../shared/projectWorkspaceKey.js'
import {
  buildMemorySystemBlock,
  classifyMemoryFreshness,
  memoryInjectionTokenCap,
  selectActiveMemoriesForInjection,
  touchMemoryUsage,
} from './memoryStore.js'
import { fitMemorySystemBlock } from './memoryPromptRendering.js'
import { traverseMemoryGraph } from './knowledgeGraph.js'
import { getScopedTurnProjectDirectory } from './localFileAccessService.js'
import { logWarn } from '../utils/logger.js'

const DEFAULT_TOKEN_CAP = 800
const DEFAULT_LINK_DEPTH = 1
const DEFAULT_LINK_NODES = 24
const VERIFIED_FILESYSTEM_HEADER = /^\[VERIFIED LOCAL FILESYSTEM ACCESS\][ \t]*$/imu
const VERIFIED_FILESYSTEM_ENTRY = /^Path: ([^\r\n]+)\r?\nTool: (?:list_directory|read_file|local_path_probe)\r?\n(?:Access )?Succeeded: yes[ \t]*$/gimu
const LEGACY_FILESYSTEM_SUCCESS = /^\[VERIFIED LOCAL FILESYSTEM ACCESS\][ \t]*\r?\n(?:Access )?Succeeded: yes[ \t]*$/imu
// A failed build that merely mentions read_file is not evidence of a disabled
// capability. Match explicit negative availability statements, not unrelated
// words such as 'failure' or 'cannot' anywhere in a memory.
const UNAVAILABLE_FILESYSTEM_CAPABILITY = /\bWORKSPACE_FS_ENABLED\s*(?:[=:]\s*(?:0|false)|(?:is\s+)?(?:disabled|not enabled|off))\b|\b(?:local\s+)?(?:file\s*system|list_directory(?:\s+and\s+read_file)?|read_file)(?:\s+access)?\s+(?:is|are|was|were|remains?)\s+(?:unavailable|disabled|not\s+enabled)\b|(?:本地文件系统|文件系统|list_directory|read_file)(?:访问|功能|工具)?(?:当前|已|仍)?(?:未启用|未开启|不可用|被禁用|禁用)/iu

export function memoryBelongsToDifferentWorkspace(memory, activeProjectDirectory = '') {
  const bound = projectWorkspaceKey(memory?.frontmatter?.workspace)
  // Unknown legacy ownership stays unbound. Explicitly scoped records must
  // match the selected root, including for nested checkouts and pinned notes.
  return bound !== '' && (!bound || bound !== projectWorkspaceKey(activeProjectDirectory))
}

// Legacy frontend probe text is a retrieval hint only, not an authenticated
// host receipt or permission. Never suppress a mixed note carrying an independent
// failure on the strength of it; retain the note when the claim is ambiguous.
const OTHER_FAILURE_FACT = /\b(?:fail(?:ed|ure|s)?|regression|error|cannot|can't|broken|timed\s+out|timeout)\b|失败|故障|报错|超时|无法|异常/iu

function hasCurrentFilesystemEvidence(memory, query) {
  const prompt = String(query || '')
  const header = VERIFIED_FILESYSTEM_HEADER.exec(prompt)
  if (!header) return false
  const bound = projectWorkspaceKey(memory?.frontmatter?.workspace)
  const block = prompt.slice(header.index).split(/\r?\n(?=\[[A-Z][A-Z ]+\])/u, 1)[0]
  for (const [, source] of block.matchAll(VERIFIED_FILESYSTEM_ENTRY)) {
    const path = projectWorkspaceKey(source)
    if (path && (bound === '' || (bound && (path === bound || path.startsWith(bound.endsWith('/') ? bound : bound + '/'))))) return true
  }
  // Older host receipts omitted the operation/path. They can invalidate only
  // an unbound generic availability claim, never a project-scoped note.
  return bound === '' && LEGACY_FILESYSTEM_SUCCESS.test(block)
}

export function memoryContradictsVerifiedFilesystem(memory, query = '') {
  if (!hasCurrentFilesystemEvidence(memory, query)) return false
  const text = [memory?.title, memory?.body].filter(Boolean).join('\n')
  if (!UNAVAILABLE_FILESYSTEM_CAPABILITY.test(text)) return false
  const remaining = text.replace(new RegExp(UNAVAILABLE_FILESYSTEM_CAPABILITY.source, 'giu'), '')
  return !OTHER_FAILURE_FACT.test(remaining)
}


function emptyContext({ query = '', error = null } = {}) {
  return {
    memories: [],
    memoryIds: [],
    freshness: [],
    text: '',
    totalChars: 0,
    diagnostics: {
      failed: !!error,
      error: error ? String(error?.message || error) : null,
      query: String(query || ''),
      linkedCount: 0,
      suppressedMemoryIds: [],
      linkTruncated: false,
      touched: false,
      touchFailed: false,
      retrieval: null,
    },
  }
}

function safeWarn(logger, message, meta) {
  try {
    logger('memory.context', message, meta)
  } catch {
    // Observability must never turn optional prompt context into a hard failure.
  }
}

function prioritizeProjectMemories(candidates, activeDirectory, query) {
  const root = projectWorkspaceKey(activeDirectory)
  const terms = String(query || '').replaceAll('\\', '/').toLowerCase()
    .match(/(?:[\p{L}\d_@.-]+\/)*[\p{L}\d_-]+\.[a-z0-9]{1,10}\b/gu)?.slice(0, 12) || []
  const ranked = candidates.map(memory => {
    const workspace = projectWorkspaceKey(memory.frontmatter?.workspace)
    const local = memory.type === 'project' && root && workspace === root
    const text = `${memory.title || ''}\n${memory.body || ''}`.replaceAll('\\', '/').toLowerCase()
    const exactPath = terms.some(term => text.includes(term))
    // Preserve the retrieval order inside each tier, including semantic hits.
    const tier = memory.pinned ? 4 : local && exactPath ? 3 : exactPath ? 2 : local ? 1 : 0
    return { memory, workspace, tier }
  }).sort((left, right) => right.tier - left.tier)
  const seen = new Set()
  const result = []
  for (const { memory, workspace } of ranked) {
    const body = String(memory.body || '').trim()
    const key = JSON.stringify([memory.agentId, memory.type, workspace, body])
    if (body && seen.has(key)) continue
    seen.add(key)
    result.push(memory)
  }
  return result
}

/**
 * 为 chat turn、job 与 subagent 准备同一种长期记忆注入数据。
 *
 * 调用方只需把 `text` 作为 system message 注入。所有 DB/图谱/usage 异常都在
 * 本服务内降级，返回稳定的空上下文或无链接的基础上下文，不阻断模型调用。
 */
export function prepareMemoryInjectionContext({
  userId,
  agentId = null,
  query = '',
  tokenCap = DEFAULT_TOKEN_CAP,
  now = Date.now(),
  linkDepth = DEFAULT_LINK_DEPTH,
  maxLinkedNodes = DEFAULT_LINK_NODES,
  touch = true,
  queryVector = null,
  querySpace = null,
  signal = null,
  semanticLimits = {},
  projectDirectory = null,
} = {}, dependencies = {}) {
  if (!userId) return emptyContext({ query })
  if (signal?.aborted) return emptyContext({ query })
  const selectMemories = dependencies.selectActiveMemoriesForInjection || selectActiveMemoriesForInjection
  const traverseLinks = dependencies.traverseMemoryGraph || traverseMemoryGraph
  const buildBlock = dependencies.buildMemorySystemBlock || buildMemorySystemBlock
  const touchUsage = dependencies.touchMemoryUsage || touchMemoryUsage
  const warn = dependencies.logWarn || logWarn

  const activeProjectDir = String(projectDirectory ?? getScopedTurnProjectDirectory({ userId }) ?? '').trim()
  let picked
  try {
    picked = selectMemories({ userId, agentId, query, tokenCap, queryVector, querySpace, signal, semanticLimits, now, deferFitting: true,
      projectDirectory: activeProjectDir })
  } catch (error) {
    safeWarn(warn, error?.message || error, { userId, agentId })
    return emptyContext({ query, error })
  }
  if (picked?.diagnostics?.semantic?.truncated) {
    const { code, scanned, coverage } = picked.diagnostics.semantic
    safeWarn(warn, 'Semantic memory recall is partial; lexical recall remains available', {
      userId, agentId, code, scanned, coverage,
    })
  }

  const seeds = Array.isArray(picked?.memories) ? picked.memories : []
  const visibleSeeds = seeds.filter(memory => !memoryBelongsToDifferentWorkspace(memory, activeProjectDir))
  let linked = []
  let linkTruncated = false
  if (visibleSeeds.length && Number(linkDepth) > 0) {
    try {
      const graph = traverseLinks({
        userId,
        agentId,
        seedIds: visibleSeeds.map((memory) => memory.id),
        maxDepth: linkDepth,
        maxNodes: maxLinkedNodes,
        direction: 'both',
        projectDirectory: activeProjectDir,
      })
      const seedIds = new Set(seeds.map((memory) => memory.id))
      linked = (Array.isArray(graph?.memories) ? graph.memories : [])
        .filter((memory) => !seedIds.has(memory.id))
        .sort((a, b) => (
          Number(graph?.depthById?.[a.id] || 0) - Number(graph?.depthById?.[b.id] || 0)
          || Number(b.pinned) - Number(a.pinned)
          || Number(b.updatedAt || 0) - Number(a.updatedAt || 0)
          || String(a.id).localeCompare(String(b.id))
        ))
      linkTruncated = !!graph?.truncated
    } catch (error) {
      safeWarn(warn, error?.message || error, { userId, agentId, phase: 'memory_links' })
    }
  }

  const deduped = [...new Map([...seeds, ...linked].map((memory) => [memory.id, memory])).values()]
  // A current-looking frontend probe can make a narrow legacy availability
  // note stale for retrieval, but never establishes permissions or invalidates
  // an unrelated failure. Project memories are always fenced again here,
  // including graph-expanded candidates.
  const isSuppressed = (memory) => (
    memoryContradictsVerifiedFilesystem(memory, query)
    || memoryBelongsToDifferentWorkspace(memory, activeProjectDir)
  )
  const suppressedMemories = deduped.filter(isSuppressed)
  const candidates = deduped
    .filter((memory) => !isSuppressed(memory))
    .map((memory) => ({
      ...memory,
      freshness: classifyMemoryFreshness(memory.updatedAt, { now }),
    }))
  let fitted
  try {
    const ranked = prioritizeProjectMemories(candidates, activeProjectDir, query)
    fitted = fitMemorySystemBlock(ranked, { tokenCap: memoryInjectionTokenCap(tokenCap), query, buildBlock, now })
  } catch (error) {
    safeWarn(warn, error?.message || error, { userId, agentId, phase: 'render' })
    return emptyContext({ query, error })
  }
  const freshness = fitted.memories.map((memory) => ({
    id: memory.id,
    ...(memory.freshness || classifyMemoryFreshness(memory.updatedAt, { now })),
  }))
  const freshnessById = new Map(freshness.map((item) => [item.id, item]))
  const memories = fitted.memories.map((memory) => ({
    ...memory,
    freshness: freshnessById.get(memory.id),
  }))

  const memoryIds = memories.map((memory) => memory.id)
  let touched = false
  let touchFailed = false
  if (touch && memoryIds.length) {
    try {
      touchUsage(userId, memoryIds)
      touched = true
    } catch (error) {
      touchFailed = true
      safeWarn(warn, error?.message || error, { userId, agentId, phase: 'touch' })
    }
  }

  return {
    memories,
    memoryIds,
    freshness,
    text: fitted.text,
    totalChars: fitted.totalChars,
    diagnostics: {
      failed: false,
      error: null,
      query: String(query || ''),
      linkedCount: memories.filter((memory) => !seeds.some((seed) => seed.id === memory.id)).length,
      suppressedMemoryIds: suppressedMemories.map((memory) => memory.id),
      linkTruncated,
      touched,
      touchFailed,
      retrieval: picked?.diagnostics || null,
      tokenTruncated: fitted.tokenTruncated || !!picked?.diagnostics?.tokenTruncated,
    },
  }
}
