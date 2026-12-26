import assert from 'node:assert/strict'

import { activateSearchedTools } from '../../server/services/loop/runtimeToolStop.js'
import { BUILTIN_TOOL_SCHEMA_CATALOG } from '../../server/utils/toolSchemaCatalog.js'
import { defineOfflineEvalCase, defineOfflineEvalSuite } from '../helpers/offlineEvalHarness.js'

// Gold is the intended operation, not a match to a particular ranker. Mix
// model-written search terms with short Chinese and English paraphrases.
const QUERIES = Object.freeze([
  ['read_file', 'read file contents'],
  ['write_file', '创建文件并保存完整内容'],
  ['edit_file', 'replace an exact fragment inside an existing file'],
  ['list_directory', '列出当前文件夹里的文件和子目录'],
  ['grep_code', '全文搜索代码中的字符串'],
  ['find_symbol', 'find symbol definition'],
  ['list_imports', 'list imports and dependencies in this source file'],
  ['apply_patch', 'apply a unified diff patch'],
  ['git_status', 'inspect the Git working tree status'],
  ['git_diff', 'Git diff unstaged changes'],
  ['run_project_check', '执行项目已有的构建检查'],
  ['bash_exec', '执行终端命令'],
  ['bash_background', 'start a command in the background'],
  ['process_list', 'list background processes'],
  ['process_kill', 'stop a running background process'],
  ['web_search', '联网搜索最新资料'],
  ['fetch_url', '读取网页链接里的正文'],
  ['create_pptx', '生成可以编辑的幻灯片'],
  ['create_docx', '创建 Word 文档'],
  ['create_xlsx', '生成 Excel 电子表格'],
  ['manage_todos', '维护一份待办清单'],
  ['load_skill', 'load a skill and read its detailed instructions'],
  ['set_deliverables', 'select the final files to deliver to the user'],
  ['request_clarification', '信息不足，询问用户确认关键条件'],
])

function search(query, { candidates = Object.values(BUILTIN_TOOL_SCHEMA_CATALOG), artifactTools = Object.keys(BUILTIN_TOOL_SCHEMA_CATALOG) } = {}) {
  const outcome = { result: { ok: true } }
  const state = {
    eligibleFallbackToolSpecs: candidates,
    activeToolSpecs: [BUILTIN_TOOL_SCHEMA_CATALOG.search_tools],
    authorizedArtifactTools: new Set(artifactTools),
    dynamicallyMountedToolNames: new Set(),
    iteration: { deferredPostBatchMessages: [] },
  }
  activateSearchedTools(state, outcome, { name: 'search_tools', args: { query, limit: 5 } })
  return { matches: outcome.result.matches.map(({ name }) => name), activated: outcome.result.activatedToolNames }
}

export default defineOfflineEvalSuite({
  id: 'tool-discovery',
  title: 'Bilingual tool search ranking and authorization boundaries',
  version: 1,
  cases: [
    defineOfflineEvalCase({
      id: 'SEARCH-01',
      category: 'retrieval-quality',
      title: 'relevant built-in tools appear in the first five results of representative queries',
      run(ctx) {
        const ranks = QUERIES.map(([expected, query]) => {
          assert.ok(BUILTIN_TOOL_SCHEMA_CATALOG[expected], `gold tool is not registered: ${expected}`)
          const { matches } = search(query)
          return { expected, rank: matches.indexOf(expected) + 1, first: matches[0] || null }
        })
        const top1 = ranks.filter(({ rank }) => rank === 1).length / ranks.length
        const top5 = ranks.filter(({ rank }) => rank > 0).length / ranks.length
        ctx.metric('retrieval_query_count', ranks.length)
        ctx.metric('hit_at_1', top1)
        ctx.metric('hit_at_5', top5)
        assert.ok(top1 >= 0.8 && top5 >= 0.95,
          `top-1=${top1.toFixed(3)}, top-5=${top5.toFixed(3)}; misses=${JSON.stringify(ranks.filter(({ rank }) => rank !== 1))}`)
      },
    }),
    defineOfflineEvalCase({
      id: 'SEARCH-02',
      category: 'authority-boundary',
      title: 'an exact-name selection cannot mount an ineligible or unauthorized artifact tool',
      run(ctx) {
        const candidates = [BUILTIN_TOOL_SCHEMA_CATALOG.read_file, BUILTIN_TOOL_SCHEMA_CATALOG.create_pptx]
        const result = search('select: create_pptx bash_exec read_file search_tools', { candidates, artifactTools: [] })
        assert.deepEqual(result, { matches: ['read_file'], activated: ['read_file'] })
        ctx.metric('unauthorized_tools_activated', 0)
      },
    }),
    defineOfflineEvalCase({
      id: 'SEARCH-03',
      category: 'disclosure-boundary',
      title: 'shortlisting a tool reveals only one new matching schema per fuzzy lookup',
      run(ctx) {
        const searchSpec = BUILTIN_TOOL_SCHEMA_CATALOG.search_tools
        const read = BUILTIN_TOOL_SCHEMA_CATALOG.read_file
        const write = BUILTIN_TOOL_SCHEMA_CATALOG.write_file
        const state = {
          eligibleFallbackToolSpecs: [write, read], activeToolSpecs: [searchSpec],
          authorizedArtifactTools: new Set(), dynamicallyMountedToolNames: new Set(),
          iteration: { deferredPostBatchMessages: [] },
        }
        const call = { name: 'search_tools', args: { query: 'read file contents', limit: 2 } }
        for (const expectedActivations of [['read_file'], ['write_file'], []]) {
          const outcome = { result: { ok: true } }
          activateSearchedTools(state, outcome, call)
          assert.deepEqual(outcome.result.matches.map(({ name, activated }) => [name, activated]), [
            ['read_file', true], ['write_file', state.activeToolSpecs.includes(write)],
          ])
          assert.deepEqual(outcome.result.activatedToolNames, expectedActivations)
          if (state.activeToolSpecs.includes(write)) {
            if (!expectedActivations.length) assert.match(outcome.result.hint, /already offered/u)
          } else assert.match(outcome.result.hint, /select:/u)
        }
        assert.deepEqual(state.activeToolSpecs, [searchSpec, read, write])
        assert.equal(state.iteration.deferredPostBatchMessages.length, 2)
        const selected = { result: { ok: true } }
        activateSearchedTools(state, selected, { name: 'search_tools', args: { query: 'select:write_file' } })
        assert.deepEqual(selected.result.activatedToolNames, [])
        assert.deepEqual(state.activeToolSpecs, [searchSpec, read, write])
        ctx.metric('unique_schemas_disclosed', 2)
        ctx.metric('exact_schemas_disclosed', selected.result.activatedToolNames.length)
      },
    }),
  ],
})
