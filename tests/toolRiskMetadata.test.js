import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getDynamicTool,
  getBuiltinSpec,
  getToolMetadata,
  listBuiltinNames,
  registerDynamicTool,
  resolveSpecsForMode,
  unregisterDynamicTool,
} from '../server/services/toolRegistry.js'
import { classifyToolRisk } from '../server/utils/approvalPolicy.js'

const spec = { type: 'function', function: { name: 'read_user_data', parameters: { type: 'object', properties: {} } } }

test('dynamic tools default to approval-required external risk', () => {
  registerDynamicTool({ name: 'read_user_data', origin: 'mcp', spec })
  try {
    const metadata = getDynamicTool('read_user_data').metadata
    assert.equal(metadata.riskClass, 'external')
    assert.equal(metadata.category, 'external')
    assert.equal(metadata.riskLevel, 'high')
    assert.equal(metadata.requiredApproval, true)
    assert.equal(metadata.requiresApproval, true)
    assert.equal(metadata.isReadOnly, false)
    assert.equal(metadata.isConcurrencySafe, false)
    assert.equal(metadata.interruptBehavior, 'block')
    assert.equal(metadata.isDestructive, true)
    assert.equal(typeof metadata.getPath, 'function')
    assert.equal(metadata.origin, 'mcp')
    assert.equal(metadata.source, 'fallback')
  } finally { unregisterDynamicTool('read_user_data') }
})

test('explicit read-only metadata is preserved', () => {
  registerDynamicTool({ name: 'safe_lookup', origin: 'connector', spec, metadata: { riskClass: 'read' } })
  try {
    assert.equal(getDynamicTool('safe_lookup').metadata.requiresApproval, false)
    assert.equal(getDynamicTool('safe_lookup').metadata.readOnly, true)
    assert.equal(getDynamicTool('safe_lookup').metadata.isConcurrencySafe, true)
    assert.equal(getDynamicTool('safe_lookup').metadata.interruptBehavior, 'cancel')
    assert.equal(getDynamicTool('safe_lookup').metadata.riskLevel, 'low')
    assert.equal(getDynamicTool('safe_lookup').metadata.category, 'read')
    assert.equal(getDynamicTool('safe_lookup').metadata.source, 'declared')
  } finally { unregisterDynamicTool('safe_lookup') }
})

test('every builtin spec carries a complete explicit risk declaration', () => {
  const names = listBuiltinNames()
  // A count guard, not a frozen list: any new built-in tool must be declared
  // here with complete risk metadata before it can ship. The count moved 66 → 67
  // when `record_experience` was added (write_local, exclusive, approval-free
  // bookkeeping into the workspace's own .agent/ journal), 67 → 75 with the
  // preview family (three read-only page reads and five that act inside the
  // reader's own dev server), 75 → 76 with `find_files` (read-only, parallel-
  // safe name/glob discovery — the read+concurrency-safe twin of grep_code),
  // 76 → 77 with `inspect_visual_artifact` (read-only local visual rendering),
  // 77 → 78 with `goal_plan_propose` (model-initiated unapproved plan draft),
  // and 78 → 79 with `draft_text` (turn-scoped text composition).
  // See the declarations in toolSchemaMetadata for the per-tool rationale.
  assert.equal(names.length, 79)
  for (const name of names) {
    const spec = getBuiltinSpec(name)
    assert.ok(spec?.metadata, `${name} metadata`)
    assert.ok(['low', 'medium', 'high'].includes(spec.metadata.riskLevel), `${name} riskLevel`)
    assert.equal(typeof spec.metadata.requiredApproval, 'boolean', `${name} requiredApproval`)
    assert.ok(['read', 'write_local', 'exec', 'external'].includes(spec.metadata.category), `${name} category`)
    assert.equal(typeof spec.metadata.isConcurrencySafe, 'boolean', `${name} concurrency`)
    assert.equal(getToolMetadata(name).source, 'declared', `${name} source`)
  }
})

test('draft_text composes turn-local text and leaves file approval to the writer', () => {
  const metadata = getToolMetadata('draft_text')
  assert.equal(metadata.origin, 'builtin')
  assert.equal(metadata.source, 'declared')
  assert.equal(metadata.riskClass, 'read')
  assert.equal(metadata.isReadOnly, true)
  assert.equal(metadata.isDestructive, false)
  assert.equal(metadata.isConcurrencySafe, true)
  assert.equal(metadata.requiredApproval, false)

  const args = { key: 'body', text: 'sample' }
  const normal = { mode: 'all', permissionMode: 'normal' }
  const draft = classifyToolRisk('draft_text', args, { ...normal, metadata })
  assert.equal(draft.needsApproval, false)
  assert.notEqual(draft.denied, true)
  const writer = classifyToolRisk('write_file', { path: 'notes.txt', content: args.text }, {
    ...normal, metadata: getToolMetadata('write_file'),
  })
  assert.equal(writer.needsApproval, true)
  assert.equal(resolveSpecsForMode('plan').some(entry => entry.name === 'draft_text'), false)
  assert.equal(classifyToolRisk('draft_text', args, { permissionMode: 'plan', metadata }).denied, true)
})

test('skill and tool discovery controls are read-only and never grant execution approval', () => {
  for (const name of ['load_skill', 'search_tools']) {
    const metadata = getToolMetadata(name)
    assert.equal(metadata.source, 'declared')
    assert.equal(metadata.riskClass, 'read')
    assert.equal(metadata.requiredApproval, false)
    assert.equal(metadata.isReadOnly, true)
    assert.equal(metadata.isDestructive, false)
    assert.equal(metadata.isConcurrencySafe, false)
  }
})

test('selected skill resources declare read-only risk without execution authority', () => {
  const metadata = getToolMetadata('read_skill_resource')
  assert.equal(metadata.source, 'declared')
  assert.equal(metadata.riskClass, 'read')
  assert.equal(metadata.riskLevel, 'low')
  assert.equal(metadata.isReadOnly, true)
  assert.equal(metadata.requiredApproval, false)
  assert.equal(metadata.isConcurrencySafe, true)
  assert.equal(metadata.isDestructive, false)
  assert.ok(resolveSpecsForMode('plan').some((entry) => entry.name === 'read_skill_resource'))
})

test('run_code is approval-gated, exclusive, cancellable, and non-resumable', () => {
  const metadata = getToolMetadata('run_code')
  assert.equal(metadata.riskClass, 'exec')
  assert.equal(metadata.riskLevel, 'high')
  assert.equal(metadata.requiredApproval, true)
  assert.equal(metadata.requiresApproval, true)
  assert.equal(metadata.isReadOnly, false)
  assert.equal(metadata.isConcurrencySafe, false)
  assert.equal(metadata.executionMode, 'exclusive')
  assert.equal(metadata.interruptBehavior, 'cancel')
  assert.equal(metadata.isIdempotent, false)
  assert.equal(metadata.isDestructive, false)
})

test('codex_models is external, approval-gated, exclusive, and cancellable', () => {
  const metadata = getToolMetadata('codex_models')
  assert.equal(metadata.riskClass, 'external')
  assert.equal(metadata.riskLevel, 'high')
  assert.equal(metadata.requiredApproval, true)
  assert.equal(metadata.requiresApproval, true)
  assert.equal(metadata.isReadOnly, false)
  assert.equal(metadata.isConcurrencySafe, false)
  assert.equal(metadata.executionMode, 'exclusive')
  assert.equal(metadata.interruptBehavior, 'cancel')
  assert.equal(metadata.isIdempotent, true)
  assert.equal(metadata.isDestructive, false)
})

test('requiredApproval alias is normalized without breaking legacy consumers', () => {
  registerDynamicTool({
    name: 'declared_external_lookup',
    origin: 'mcp',
    spec,
    metadata: {
      riskLevel: 'medium',
      category: 'external',
      requiredApproval: false,
      isConcurrencySafe: false,
    },
  })
  try {
    const metadata = getToolMetadata('declared_external_lookup')
    assert.equal(metadata.requiredApproval, false)
    assert.equal(metadata.requiresApproval, false)
    assert.equal(metadata.riskClass, 'external')
    assert.equal(metadata.source, 'declared')
  } finally { unregisterDynamicTool('declared_external_lookup') }
})

test('unknown tools use the fail-closed fallback', () => {
  const metadata = getToolMetadata('not_registered_anywhere')
  assert.equal(metadata.category, 'external')
  assert.equal(metadata.riskLevel, 'high')
  assert.equal(metadata.requiresApproval, true)
  assert.equal(metadata.source, 'fallback')
})

test('builtin metadata derives shell read-only and path semantics per call', () => {
  const directory = getToolMetadata('list_directory', { args: { path: '.' } })
  assert.equal(directory.riskClass, 'read')
  assert.equal(directory.isReadOnly, true)
  assert.equal(directory.isConcurrencySafe, true)
  assert.equal(directory.requiresApproval, false)
  assert.equal(directory.source, 'declared')

  const read = getToolMetadata('bash_exec', { args: { command: 'git status', cwd: 'src' } })
  assert.equal(read.riskClass, 'read')
  assert.equal(read.isReadOnly, true)
  assert.equal(read.isConcurrencySafe, true)
  assert.equal(read.getPath({ cwd: 'src' }), 'src')

  const write = getToolMetadata('bash_exec', { args: { command: 'npm test' } })
  assert.equal(write.riskClass, 'exec')
  assert.equal(write.isReadOnly, false)
  assert.equal(write.interruptBehavior, 'block')

  const ambiguousRunner = getToolMetadata('run_command', { args: { command: 'git status' } })
  assert.equal(ambiguousRunner.riskClass, 'exec')
  assert.equal(ambiguousRunner.isReadOnly, false)
  assert.equal(ambiguousRunner.requiresApproval, true)

  const reflect = getToolMetadata('reflect')
  assert.equal(reflect.isReadOnly, true)
  assert.equal(reflect.isConcurrencySafe, false, 'loop-control tools must remain ordered')
})

test('PDF/archive metadata stays accurate while plan mode exposes only read-only entries', () => {
  const metadata = getToolMetadata('pdf_text')
  assert.equal(metadata.riskClass, 'read')
  assert.equal(metadata.isReadOnly, true)
  assert.equal(metadata.isConcurrencySafe, true)
  assert.equal(metadata.requiresApproval, false)

  const archiveMetadata = getToolMetadata('archive_list')
  assert.equal(archiveMetadata.riskClass, 'read')
  assert.equal(archiveMetadata.isReadOnly, true)
  assert.equal(archiveMetadata.isConcurrencySafe, true)
  assert.equal(archiveMetadata.requiresApproval, false)

  const planNames = resolveSpecsForMode('plan').map((entry) => entry.name)
  assert.ok(planNames.includes('pdf_info'))
  assert.ok(planNames.includes('pdf_text'))
  assert.ok(planNames.includes('archive_list'))
  assert.equal(planNames.includes('pdf_transform'), false)
})

test('set_deliverables is classified as non-read-only and hidden from plan mode', () => {
  const metadata = getToolMetadata('set_deliverables')
  assert.equal(metadata.isReadOnly, false)
  assert.equal(metadata.isConcurrencySafe, false)
  assert.equal(metadata.isIdempotent, true)
  assert.equal(metadata.requiresApproval, false)
  assert.equal(metadata.isDestructive, false)

  const planNames = resolveSpecsForMode('plan').map((entry) => entry.name)
  const codeNames = resolveSpecsForMode('code').map((entry) => entry.name)
  assert.equal(planNames.includes('set_deliverables'), false)
  assert.equal(codeNames.includes('set_deliverables'), true)
})

test('plan mode hides dynamic external tools from the model catalog', () => {
  registerDynamicTool({ name: 'plan_visible_external', origin: 'mcp', spec })
  try {
    const planNames = resolveSpecsForMode('plan').map((entry) => entry.name)
    assert.equal(planNames.includes('plan_visible_external'), false)
  } finally {
    unregisterDynamicTool('plan_visible_external')
  }
})

test('goal-plan tools are declared instead of falling back to approval-required external risk', () => {
  // Regression: without declared metadata these resolved to the unknown-tool
  // fallback (category `external`, requiredApproval true, isDestructive true),
  // so simply reading the agent's own plan needed a user approval card.
  const status = getToolMetadata('goal_plan_status')
  assert.equal(status.source, 'declared')
  assert.equal(status.category, 'read')
  assert.equal(status.requiredApproval, false)
  assert.equal(status.isReadOnly, true)
  assert.equal(status.isDestructive, false)

  for (const name of ['goal_step_update', 'goal_plan_rewrite']) {
    const metadata = getToolMetadata(name)
    assert.equal(metadata.source, 'declared', `${name} source`)
    assert.equal(metadata.category, 'write_local', `${name} category`)
    assert.equal(metadata.requiredApproval, false, `${name} must not need approval for plan bookkeeping`)
    assert.equal(metadata.isReadOnly, false, `${name} still counts as a mutation`)
    assert.equal(metadata.isDestructive, false, `${name} has no destructive side effect`)
  }

  // Read-only mode keeps the read tool and drops the two that mutate the plan.
  const readOnlyNames = resolveSpecsForMode('plan').map((entry) => entry.name)
  assert.ok(readOnlyNames.includes('goal_plan_status'))
  assert.ok(!readOnlyNames.includes('goal_step_update'))
  assert.ok(!readOnlyNames.includes('goal_plan_rewrite'))
})
