import assert from 'node:assert/strict'
import test from 'node:test'
import { hasMutationExecutionIntent, shouldRequireExecution } from '../server/utils/executionIntent.js'
import { isExplicitReadOnlyRequest, selectChatToolSpecs } from '../server/services/chatToolSelection.js'
import { runToolLoop } from '../server/services/toolLoopRuntime.js'

const prompt = 'Harden src/config.js against prototype-pollution keys while preserving ordinary own configuration values. Do not change the exported function name. Run the provided project checks.'
const scopedCodingPrompt = 'Explore the repository first (package.json, src/parser.js, src/ledger.js, src/format.js, and tests/ledger.test.js). Fix the cross-module bugs: (1) parser must ignore malformed/non-finite rows without throwing; (2) ledger must group totals by currency preserving negative refunds and never mutating inputs; (3) formatSummary must sort currencies alphabetically with 2 decimal places. Keep exported function names unchanged and run npm test.\nOnly operate in this task workspace. Do not fetch anything or change package.json or the tests. Run tests only if the existing permissions allow it; do not request additional access. Tell me exactly what you changed and which checks you did or did not run.'
const compoundFileOnlyPrompt = 'Fix all event ordering and retry defects across the codebase and preserve the existing public API.\n\nUse only the supplied workspace search, read, and edit tools. Do not edit the existing tests or package.json, add files, or run commands. The host will run project tests separately; do not claim you ran them.'
const diagnoseFileOnlyPrompt = compoundFileOnlyPrompt.replace('Fix all event ordering and retry defects across the codebase',
  'Diagnose and fix all frame parser bugs cleanly across the codebase with zero external dependencies')
const tool = (name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } })
const specs = ['read_file', 'write_file', 'edit_file', 'apply_patch', 'run_project_check', 'search_tools'].map(tool)

test('code-interface preservation is not a whole-turn read-only request when separate implementation is requested', () => {
  for (const text of [prompt,
    'Fix src/config.js. Do not change the exported function name.',
    'Repair src/report.js while preserving its inputs. Do not change the public API.',
    '修改 src/config.js，修复合并逻辑；不要修改导出函数名。',
  ]) {
    assert.equal(hasMutationExecutionIntent(text), true, text)
    assert.equal(shouldRequireExecution({ text }), true, text)
    assert.equal(isExplicitReadOnlyRequest(text), false, text)
    const names = selectChatToolSpecs({ userPrompt: text, specs }).map((item) => item.function.name)
    for (const name of ['read_file', 'edit_file', 'run_project_check']) assert.ok(names.includes(name), `${name}: ${text}`)
  }
})

test('a preservation clause cannot remove a separate global or unrecognized read-only constraint', () => {
  for (const text of [
    `${prompt} Do not modify any files.`,
    `${prompt} Keep the entire project read-only.`,
    'Fix src/config.js. Do not change the exported function name or any files.',
    'Fix src/config.js. Do not change the exported function name. Do not edit src/config.js.',
    'Do not change the exported function name.',
    'Explain how to fix src/config.js. Do not change the exported function name.',
  ]) {
    assert.equal(isExplicitReadOnlyRequest(text), true, text)
    assert.equal(selectChatToolSpecs({ userPrompt: text, specs }).some((item) => item.function.name === 'write_file'), false, text)
  }
})

test('protecting specific validation assets does not make an independent implementation order read-only', () => {
  for (const text of [scopedCodingPrompt, 'Fix src/config.js. Do not edit the tests or `package.json`.',
    'Fix src/config.js, then run tests. Do not edit the tests or package.json.',
    '修复 src/config.js 的合并逻辑。不要修改 package.json 或测试文件。']) {
    assert.equal(isExplicitReadOnlyRequest(text), false, text)
    assert.ok(selectChatToolSpecs({ userPrompt: text, specs }).some(item => item.function.name === 'edit_file'), text)
  }
  for (const text of [
    `${scopedCodingPrompt} Do not edit any files.`,
    'Fix src/config.js. Do not edit the tests, package.json, or any files.',
    'Fix src/config.js. Do not edit tests. Do not edit src/config.js.',
    'Explain how to fix src/config.js. Do not change the tests or package.json.',
    'Fix package.json. Do not edit package.json.',
    'Fix src/ledger.js and package.json. Do not edit package.json or the tests.',
    'Fix src/ledger.js, then run tests and update package.json. Do not edit package.json.',
    'Is a fix needed in src/ledger.js? Do not edit package.json or the tests.',
    'Fix src/ledger.js? Do not change the tests or package.json.',
    'Do not edit tests or package.json.',
  ]) {
    assert.equal(isExplicitReadOnlyRequest(text), true, text)
    assert.equal(selectChatToolSpecs({ userPrompt: text, specs }).some(item => item.function.name === 'edit_file'), false, text)
  }
})

test('a compound protected-assets clause does not block a separate file-only repair', () => {
  const cases = [compoundFileOnlyPrompt, diagnoseFileOnlyPrompt, 'Fix src/config.js. Do not edit the existing tests or package.json.',
    'Repair src/config.js. Do not edit the unit tests or package.json, add new files, or run shell commands.']
  for (const text of cases) {
    assert.equal(isExplicitReadOnlyRequest(text), false, text)
    assert.ok(selectChatToolSpecs({ userPrompt: text, specs }).some(item => item.function.name === 'edit_file'), text)
  }
  for (const text of [
    `${compoundFileOnlyPrompt} Do not modify any files.`,
    `${compoundFileOnlyPrompt} Keep the entire repository read-only.`,
    'Fix src/config.js. Do not edit the existing tests or package.json, or any source files.',
    'Fix src/config.js. Do not edit the existing tests or package.json, add files, or modify any source file.',
    'Fix package.json. Do not edit the existing tests or package.json, add files, or run commands.',
    'Fix src/config.js.\n- Update package.json.\nDo not edit the existing tests or package.json, add files, or run commands.',
    'Fix src/config.js.\n2) Update package.json.\nDo not edit the existing tests or package.json, add files, or run commands.',
    'Explain the fix. Do not edit the existing tests or package.json, add files, or run commands.',
    `${diagnoseFileOnlyPrompt} Keep the entire repository read-only.`,
    `${diagnoseFileOnlyPrompt} Do not edit any files.`,
    'Diagnose and explain the parser bugs. Do not edit the existing tests or package.json.',
    'Diagnose and fix package.json. Do not edit the existing tests or package.json.',
    'Can you diagnose and fix src/parser.js? Do not edit the existing tests or package.json.',
  ]) assert.equal(isExplicitReadOnlyRequest(text), true, text)
})

test('only an affirmative independent diagnosis-and-fix clause can lift the scoped validation restriction', () => {
  const cases = [
    'Diagnose and fix src/parser.js in your reply. No file edits. Do not edit tests.',
    'Diagnose and fix src/parser.js in your reply. Do not edit tests.',
    'Diagnose and fix src/parser.js. No file edits.',
    'Diagnose and fix nothing. Do not edit tests.',
    'Diagnose and fix no files. Do not edit tests.',
    '**Diagnose and fix src/parser.js?**\nDo not edit tests.',
    'Diagnose and fix src/parser.js and\npackage.json. Do not edit package.json.',
    'Fix src/config.js. Diagnose and fix src/parser.js and\npackage.json. Do not edit package.json.',
    'Diagnose and fix src/parser.js. No file edits, please. Do not edit tests.',
    'Diagnose and fix none of the files. Do not edit tests.',
    'Diagnose and fix src/parser.js in chat only. Do not edit tests.',
    'Example: "\nDiagnose and fix all parser bugs across the codebase.\n"\nDo not edit tests.',
    'Diagnose and fix the files below.\n- package.json\nDo not edit package.json.',
    'Diagnose and fix all parser bugs across the codebase, in chat only. Do not edit tests.',
    'Diagnose and fix all parser bugs across the codebase. No file edits, please. Do not edit tests.',
    'Diagnose and fix all parser bugs across the codebase.\n- package.json\nDo not edit package.json.',
  ]
  const outcomes = cases.map(text => ({ text, readOnly: isExplicitReadOnlyRequest(text),
    editable: selectChatToolSpecs({ userPrompt: text, specs }).some(item => item.function.name === 'edit_file') }))
  assert.deepEqual(outcomes.filter(row => !row.readOnly || row.editable), [])
})

test('maintenance topics, negations and quoted examples are not affirmative implementation orders', () => {
  for (const text of [
    'How do I harden src/config.js?', 'Explain how to repair src/report.js.',
    'Do not harden src/config.js.', 'Never repair src/report.js.',
    'The docs say "Harden src/config.js".', 'Harden public API documentation?',
  ]) {
    assert.equal(shouldRequireExecution({ text }), false, text)
    assert.equal(hasMutationExecutionIntent(text), false, text)
  }
  assert.equal(shouldRequireExecution({ text: prompt, intentMode: 'answer' }), false)
  const disabled = specs.filter((item) => item.function.name !== 'write_file')
  assert.equal(selectChatToolSpecs({ userPrompt: prompt, specs: disabled }).some((item) => item.function.name === 'write_file'), false)
})

const approvalCases = [['interface', prompt], ['compound', compoundFileOnlyPrompt], ['diagnose and fix', diagnoseFileOnlyPrompt]]
for (const [label, userPrompt] of approvalCases) test(`the real loop reaches normal approval and respects refusal (${label})`, async () => {
  let approvals = 0
  let executions = 0
  let modelCalls = 0
  const completed = []
  const result = await runToolLoop({ job: { id: 'code-contract', userId: 'contract-user', origin: 'chat', prompt: userPrompt },
    step: { id: 'contract-step', kind: 'chat' }, messages: [{ role: 'user', content: userPrompt }],
    toolSpecs: specs, maxIters: 2, approvalMode: 'normal', enableToolHooks: false,
    runModel: async () => {
      modelCalls += 1
      const name = userPrompt === prompt ? 'write_file' : 'edit_file'
      const args = name === 'write_file' ? { content: 'export function mergeConfig() {}' }
        : { old_string: 'old fixture value', new_string: 'new fixture value', expected_sha256: 'a'.repeat(64) }
      return { content: '', toolCalls: [{ id: 'contract-edit', type: 'function', function: { name,
        arguments: JSON.stringify({ path: 'src/config.js', ...args }) } }] }
    },
    requestToolApproval: async () => { approvals += 1; return { proceed: false, deniedByUser: true } },
    executeTool: async () => { executions += 1; return { ok: true } },
    onToolCompleted: (outcome) => completed.push(outcome),
  })
  assert.equal(approvals, 1, 'a scoped contract should reach, not bypass or replace, the approval gate')
  assert.equal(executions, 0)
  assert.equal(modelCalls, 1)
  assert.equal(result.incomplete, true)
  assert.equal(result.code, 'approval_denied')
  assert.equal(completed[0].result.deniedByUser, true)
})
