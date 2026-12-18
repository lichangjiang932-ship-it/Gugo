import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createTurnResolutionRuntime } from '../server/services/turnResolutionRuntime.js'
import { completeIteration } from '../server/services/loop/runtime-completeIteration.js'
import { deliverySource, deliveryCue, publicationHandoff, publicationTools, readDeliverySource } from '../server/services/loop/deliverySource.js'
import { blockedExistingCopy, canForceHtmlSource, existingHtmlOffer, observeExistingHtml } from '../server/services/loop/existingHtmlDelivery.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const name = 'pelican-bicycle.html'
const html = '<!doctype html><html><head><title>Bike</title></head><body><main>'
  + 'a'.repeat(88443) + '</main></body></html>'
const resolver = createTurnResolutionRuntime({ normalizePath: value => path.resolve(value) })
const question = '交付 ' + name
const specs = ['create_html_app', 'read_file', 'draft_text'].map(n => ({
  function: { name: n, parameters: { properties: { html: { type: 'string' } } } },
}))

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-html-handoff-')))
  const target = path.join(root, name)
  fs.writeFileSync(target, html)
  t.after(() => {
    for (const file of fs.readdirSync(root)) fs.unlinkSync(path.join(root, file))
    fs.rmdirSync(root)
  })
  const receipt = (content = fs.readFileSync(target, 'utf8')) => ({
    ok: true, scope: 'workspace', absolutePath: target, sha256: digest(content),
    size: Buffer.byteLength(content), offset: 0, content,
  })
  let checkpoint = { completionGuards: { artifactDeliveryRetries: 1 }, messages: [] }
  const s = {
    locale: 'zh', job: { id: 'turn', userId: 'user', sessionId: 'session', origin: 'chat' },
    context: { tools: {} }, d: { getToolMetadata: () => ({ origin: 'builtin' }) },
    verificationProjectDirectory: root, taskWork: { exhausted: () => false },
    activeArtifactContractText: '请生成一个单文件、自包含的 HTML 页面。',
    requiresPersistedArtifact: true, localArtifactPublicationAllowed: true, artifactDelivery: { target: 'standalone' },
    expectedArtifactTools: new Set(['create_html_app']), stepArtifactTools: new Set(['create_html_app']),
    activeToolSpecs: specs, hasRequiredArtifacts: () => false, artifactIds: [], convo: [],
    deliveredArtifactTools: new Set(), mutationContentBinding: { serialize: () => ({}) },
    iter: 28, maxIters: 45, artifactDeliveryRetries: 1, artifactRecoveryPhase: 'force',
    needsDeliverableSelection: () => false, missingArtifactTools: () => ['create_html_app'],
    clearArtifactRecovery: () => { s.artifactRecoveryPhase = '' },
    artifactRecoveryActive: () => Boolean(s.artifactRecoveryPhase),
    persistTurn: async () => {}, emitToolProgress: async () => {}, protectClarification: v => v,
    finishTerminalResult: async (result, opts) => {
      checkpoint = JSON.parse(JSON.stringify({ ...checkpoint, final: opts.finalMetadata }))
      return result
    },
  }
  function observe(override = {}) {
    const r = { ...receipt(), hasMore: true, content: html.slice(0, 780), ...override }
    observeExistingHtml(s, { path: name }, r)
    observeExistingHtml(s, { path: name }, { ...r, offset: 60, content: html.slice(780, 1260) })
  }
  function resume(response, sequence = 55, type = 'clarification_response', state = checkpoint) {
    const restoredState = resolver.applyToCheckpoint(state, {
      pausedSequence: 55, resolution: { type, paused_sequence: sequence, response },
    })
    return { ...s, restoredState, convo: restoredState.messages, taskWork: { exhausted: () => false } }
  }
  async function runDraft() {
    s.iteration = {
      toolCalls: [{ name: 'draft_text', args: { key: 'part001', text: html.slice(0, 900) },
        checkpointStatus: 'completed', checkpointResult: { ok: true } }],
      artifactRecoveryToolAtIterationStart: 'create_html_app',
      artifactRecoveryPhaseAtIterationStart: 'force', steeringLeaseId: 'lease',
    }
    return completeIteration(s)
  }
  return { s, root, target, receipt, observe, runDraft, resume, checkpoint: () => checkpoint }
}

test('nine-copy failure trace pauses at draft one, resumes with an authorized source, not eight more copy calls', async t => {
  const f = fixture(t)
  f.observe()
  assert.equal(deliverySource(f.s), null)
  assert.equal(existingHtmlOffer(f.s, { answer: 'unrelated example ' + name }), null)
  assert.equal(existingHtmlOffer(f.s, { answer: '尚未完成，无法交付 ' + name }), null)
  assert.equal(existingHtmlOffer(f.s, { answer: name + ' is not ready.' }), null)
  assert.ok(existingHtmlOffer(f.s, { answer: name + ' is ready.' }))
  let attempts = 0
  let result
  for (let i = 0; i < 9; i++) {
    attempts++
    result = await f.runDraft()
    if (result.kind === 'return') break
  }
  assert.equal(attempts, 1)
  assert.equal(result.value.paused, true)
  assert.ok(result.value.clarification.question.includes(question))
  assert.equal(f.s.artifactDeliveryRetries, 1)
  assert.equal(f.s.artifactRecoveryPhase, '')
  assert.ok(!JSON.stringify(f.checkpoint()).includes(html.slice(0, 500)))
  const resumed = f.resume(question)
  assert.equal(resumed.restoredState.final, undefined)
  const source = publicationHandoff(resumed)
  assert.ok(source?.existing)
  assert.match(deliveryCue(resumed), /Do not claim it was newly edited or tested/)
  const tools = publicationTools(specs, source)
  assert.equal(tools.length, 1)
  assert.deepEqual(tools[0].function.parameters.properties.html.enum, [source.token])
  let reads = 0
  const args = await readDeliverySource({ html: source.token }, source, resumed.job, async request => {
    assert.equal(request.path, f.target)
    reads++
    return f.receipt()
  })
  assert.equal(reads, 1)
  assert.equal(args.html, html)
  assert.equal(fs.readFileSync(f.target, 'utf8'), html)
  assert.equal(blockedExistingCopy(resumed, 'draft_text', { text: html }).executed, false)
})

test('only exact user consent for this pending pause counts; regeneration cannot republish the old body', async t => {
  const f = fixture(t)
  f.observe()
  await f.runDraft()
  for (const args of [['继续'], ['yes'], ['重新生成'], ['“' + question + '”'], ['助手：' + question],
    [question, 54], [question, 55, 'user_paused_resume'], ['交付 other.html']]) {
    const resumed = f.resume(...args)
    assert.equal(publicationHandoff(resumed), null)
    assert.equal(deliverySource(resumed), null)
    assert.equal(existingHtmlOffer(resumed, { answer: name + ' is ready.' }), null)
  }
  const forged = { ...f.checkpoint(), final: { paused: true, clarification: { question } } }
  assert.equal(publicationHandoff(f.resume(question, 55, 'clarification_response', forged)), null)
  const fresh = f.resume('重新生成')
  assert.match(deliveryCue(fresh), /Generate a fresh/)
  assert.equal(blockedExistingCopy(fresh, 'create_html_app', { html }).code, 'EXISTING_HTML_COPY_BLOCKED')
  assert.equal(blockedExistingCopy(fresh, 'create_html_app', { html: '<html>new</html>' }), null)
  fresh.mutationExecutionObserved = true
  fresh.mutationContentBinding = { serialize: () => ({ [f.target]: digest(html) }) }
  assert.equal(deliverySource(fresh), null)
})

test('reopen checks the full content against the version the user approved, plus scope, owner and root', async t => {
  const f = fixture(t)
  f.observe()
  await f.runDraft()
  const r = f.resume(question)
  const ref = deliverySource(r)
  assert.ok(ref)
  for (const override of [{ approvalMode: 'plan' }, { explicitReadOnlyConstraint: true }, { signal: { aborted: true } },
    { activeArtifactContractText: 'new goal' }, { appliedSteeringIds: new Set(['new']) },
    { context: { tools: { execute: () => {} } } }, { d: { getToolMetadata: () => ({ origin: 'dynamic' }) } },
    ...[{ id: 'other' }, { sessionId: 'other' }, { userId: 'other' }].map(v => ({ job: { ...r.job, ...v } }))]) {
    assert.equal(deliverySource({ ...r, ...override }), null)
  }
  const reopen = async read => readDeliverySource({ html: ref.token }, ref, r.job, read)
  for (const flags of [{ denied: true }, { ok: false }, { hasMore: true }, { scope: 'unmanaged' },
    { absolutePath: path.join(f.root, '_sheet.html') }, { content: html.slice(0, 256) }]) {
    await assert.rejects(() => reopen(async () => ({ ...f.receipt(), ...flags })), { code: 'DELIVERY_SOURCE_INVALID' })
  }
  fs.writeFileSync(f.target, html.replace('Bike', 'Test'))
  await assert.rejects(() => reopen(async () => f.receipt()), { code: 'DELIVERY_SOURCE_INVALID' })
  fs.writeFileSync(f.target, html)
  fs.linkSync(f.target, path.join(f.root, 'second.html'))
  assert.equal(deliverySource(r), null)
  await assert.rejects(() => reopen(async () => f.receipt()), { code: 'DELIVERY_SOURCE_INVALID' })
})

test('an HTML write with spaces and punctuation prevents offering an older page', t => {
  const f = fixture(t)
  f.observe()
  const target = path.join(f.root, '鹈鹕的昼夜骑行 · SVG（单文件）.html')
  fs.writeFileSync(target, html)
  assert.equal(canForceHtmlSource(f.s, { target }), true)
  f.s.mutationContentBinding = { serialize: () => ({ [target]: digest(html) }) }
  assert.equal(existingHtmlOffer(f.s, { answer: name + ' is ready.' }), null)
})

test('preview, temporary, outside, untrusted or ambiguous reads and existing current writes never prompt for reuse', t => {
  const f = fixture(t)
  for (const file of ['_sheet.html', 'tmp.html', 'bike-preview.html', 'audit-1.html']) {
    const target = path.join(f.root, file)
    fs.writeFileSync(target, html)
    for (let i = 0; i < 2; i++) observeExistingHtml(f.s, { path: file }, { ...f.receipt(), absolutePath: target })
    assert.equal(existingHtmlOffer(f.s, { answer: file + ' is ready.' }), null)
  }
  for (const flags of [{ ok: false }, { denied: true }, { dryRun: true }, { sha256: null }, { truncated: true },
    { size: 5242881 }, { absolutePath: path.resolve(f.root, '..', name) }]) {
    f.observe(flags)
    assert.equal(existingHtmlOffer(f.s, { answer: name + ' is ready.' }), null)
  }
  f.s.explicitReadOnlyConstraint = true
  f.observe()
  f.s.explicitReadOnlyConstraint = false
  assert.equal(existingHtmlOffer(f.s, { answer: name + ' is ready.' }), null)
  f.observe()
  f.s.mutationContentBinding = { serialize: () => ({ [f.target]: digest(html) }) }
  assert.equal(existingHtmlOffer(f.s, { answer: name + ' is ready.' }), null)
  f.s.mutationExecutionObserved = true
  f.s.forcedArtifactToolName = 'create_html_app'
  f.s.forcedArtifactRequestPending = () => true
  assert.equal(publicationHandoff(f.s)?.sha, digest(html))
  for (const artifact of ['_sheet.html', 'tmp.html', 'bike-preview.html', 'audit-1.html']) {
    f.s.mutationContentBinding = { serialize: () => ({ [path.join(f.root, artifact)]: digest(html) }) }
    assert.equal(publicationHandoff(f.s), null)
    assert.equal(deliverySource(f.s), null)
  }
  f.s.mutationContentBinding = { serialize: () => ({}) }
  const other = path.join(f.root, 'other.html')
  fs.writeFileSync(other, html)
  observeExistingHtml(f.s, { path: 'other.html' }, { ...f.receipt(), absolutePath: other })
  assert.equal(existingHtmlOffer(f.s, { answer: name + ' is ready.' }), null)
})
