import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { WEBPAGE_PROMPT_POLICY, WEBPAGE_VISUAL_POLICY } from '../shared/webpagePromptPolicy.js'
import { SKILLS } from '../src/data/skillCatalog.js'
import { buildArtifactPrompt } from '../server/services/jobPromptBlocks.js'
import { applySkillQualityContract } from '../server/utils/skillQuality.js'
import { selectJobToolSpecs, SERVER_TOOL_SPECS } from '../server/services/loop/heuristics/toolSelection.js'
import { clearVerifiedMutationTargets } from '../server/services/loop/heuristics/mutationVerification.js'
import { PROJECT_SCOPE_TARGET } from '../server/services/loop/heuristics/constants.js'
import { captureWorkspaceFsBaseline } from '../server/services/loop/workspaceFsBaseline.js'
import { verifyLightModePendingMutations } from '../server/services/loop/lightMutationDiskVerifier.js'
import { selectExecutionShortStep, setExecutionShortStepInstruction, shortStepReasoningChars } from '../server/services/loop/executionShortStep.js'
import { replaceWebpagePromptContext, WEBPAGE_RUNTIME_PROMPT } from '../server/services/loop/runtime-initializeArtifactSteering.js'
import { normalizeMutationTarget } from '../server/services/loop/heuristics/mutationClassification.js'

test('non-Git workspace sentinel resolves via workspaceFsBaseline without requiring git_status', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-nongit-webpage-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const baseline = captureWorkspaceFsBaseline(dir)
  assert.ok(baseline, 'expected non-Git baseline')

  const htmlFile = path.join(dir, 'pelican-bicycle.html')
  fs.writeFileSync(htmlFile, '<!doctype html><html><body><svg viewBox="0 0 800 500"></svg></body></html>', 'utf8')

  // 1. list_directory on a non-Git project expands <workspace> to the real changed file(s)
  const pendingFromList = new Set([PROJECT_SCOPE_TARGET])
  const cleared = clearVerifiedMutationTargets(
    pendingFromList,
    { name: 'list_directory', args: { path: dir } },
    { ok: true, path: dir, entries: [{ name: 'pelican-bicycle.html', type: 'file' }] },
    { projectDirectory: dir, workspaceGitBaseline: null, workspaceFsBaseline: baseline },
  )
  assert.equal(cleared, true)
  assert.equal(pendingFromList.has(PROJECT_SCOPE_TARGET), false)
  assert.deepEqual([...pendingFromList], [normalizeMutationTarget(htmlFile)])

  // 2. Guided mode non-Git project-scope disk verifier clears <workspace> while leaving concrete unread files untouched
  const guidedState = {
    loopPolicyMode: 'guided',
    verificationProjectDirectory: dir,
    workspaceGitBaseline: null,
    workspaceFsBaseline: baseline,
    pendingMutationTargets: new Set([PROJECT_SCOPE_TARGET, htmlFile]),
    pendingDeletionTargets: new Set(),
    convo: [],
    hostVerifiedLocalPaths: new Set(),
  }
  const verified = await verifyLightModePendingMutations(guidedState, { allowNonGitProjectScope: true })
  assert.equal(verified.verifiedCount, 1)
  assert.equal(guidedState.pendingMutationTargets.has(PROJECT_SCOPE_TARGET), false)
  assert.equal(guidedState.pendingMutationTargets.has(htmlFile), true, 'concrete file target still requires explicit readback in guided mode')
})

test('continuation prompt inherits HTML artifact authorization and mounts inspect_visual_artifact', () => {
  const previousPrompt = '画一个鹈鹕骑自行车，在一个html里面使用svg画'
  const firstTurnNames = selectJobToolSpecs({
    userPrompt: previousPrompt,
    origin: 'chat',
    specs: SERVER_TOOL_SPECS,
  }).map((spec) => spec.function.name)
  assert.ok(firstTurnNames.includes('create_html_app'), `expected create_html_app in ${firstTurnNames.join(', ')}`)
  assert.ok(firstTurnNames.includes('inspect_visual_artifact'), `expected inspect_visual_artifact in ${firstTurnNames.join(', ')}`)

  const continuationNames = selectJobToolSpecs({
    userPrompt: '继续',
    previousUserPrompt: previousPrompt,
    origin: 'chat',
    specs: SERVER_TOOL_SPECS,
  }).map((spec) => spec.function.name)
  assert.ok(continuationNames.includes('create_html_app'), `continuation must retain create_html_app, got: ${continuationNames.join(', ')}`)
  assert.ok(continuationNames.includes('inspect_visual_artifact'), `continuation must retain inspect_visual_artifact, got: ${continuationNames.join(', ')}`)
})

test('webpage skill, job prompt, runtime context, and short-step prompt enforce SVG craft and anti-thrash rules', () => {
  const webpageSkill = SKILLS.find((skill) => skill.id === 'webpage')
  assert.ok(webpageSkill?.systemPrompt.includes(WEBPAGE_PROMPT_POLICY))
  assert.ok(webpageSkill?.systemPrompt.includes(WEBPAGE_VISUAL_POLICY))
  assert.match(webpageSkill.systemPrompt, /inspect_visual_artifact/)
  assert.match(webpageSkill.systemPrompt, /shared coordinate skeleton/i)
  assert.match(webpageSkill.systemPrompt, /git init/i)

  const jobPrompt = buildArtifactPrompt(new Set(['create_html_app']))
  assert.ok(jobPrompt.includes(WEBPAGE_PROMPT_POLICY))
  assert.ok(jobPrompt.includes(WEBPAGE_VISUAL_POLICY))

  const qualityPrompt = applySkillQualityContract({ id: 'webpage', systemPrompt: 'Build HTML.' })
  assert.match(qualityPrompt, /inspect_visual_artifact/)

  const injected = replaceWebpagePromptContext([{ role: 'user', content: '画一个html页面' }], { enabled: true })
  assert.equal(injected[0].content, WEBPAGE_RUNTIME_PROMPT)
  assert.equal(replaceWebpagePromptContext(injected, { enabled: false }).length, 1)

  const tools = SERVER_TOOL_SPECS.filter(({ function: spec }) => spec.name === 'create_html_app')
  const plan = selectExecutionShortStep({
    job: { origin: 'chat' },
    approvalMode: 'acceptEdits',
    requiresPersistedArtifact: true,
    missingArtifactTools: () => ['create_html_app'],
    convo: [{ role: 'user', content: '画一个鹈鹕骑自行车，在一个html里面使用svg画' }],
    iter: 0,
  }, tools, {})
  assert.equal(plan?.tool, 'create_html_app')
  assert.ok(plan.chars >= 32_000 && plan.chars > shortStepReasoningChars({}), `expected calibrated cap >= 32000 for create_html_app, got ${plan.chars}`)
  const convo = [{ role: 'user', content: 'test' }]
  setExecutionShortStepInstruction(convo, plan)
  assert.doesNotMatch(convo.at(-1).content, /smallest usable result/i)
  assert.match(convo.at(-1).content, /complete, polished result/i)
})
