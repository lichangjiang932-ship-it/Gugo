import test from 'node:test'
import assert from 'node:assert/strict'
import { createAcceptanceGate } from '../server/services/loop/acceptanceGate.js'
import { explicitOutcomeCriteria } from '../server/services/loop/acceptanceOutcomeEvidence.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'

function makeGate(prompt, required = ['index.html', 'other.html'], saved = null) {
  const s = {
    job: { origin: 'chat' }, executionIntentText: prompt, executionScope: { projectDirectory: '/app' },
    mutationExecutionRequested: true, mutationExecutionObserved: true,
    activeToolSpecs: [{ function: { name: 'manage_todos' } }],
    restoredState: saved && { completionGuards: saved }, progressState: { changedFiles: new Set(required) },
    pendingMutationTargets: new Set(), pendingDeletionTargets: new Set(),
    requestedMutationContract: { snapshot: () => ({ required, observed: required }) },
  }
  const gate = createAcceptanceGate(s)
  s.taskWork = createTaskWork({ guards: saved, workspaceRoot: '/app', acceptance: gate })
  const observe = (name, id, args, result) => gate.observe({ name, id, args }, {
    toolExecutionAttempted: true, result: { ok: true, ...result },
  })
  const review = (type, id, verdict = 'passed') => observe('manage_todos', 'review-' + id, {
    reviews: [{ ac_id: gate.report().find(row => row.check_type === type).id,
      evidence_id: id, verdict, reason: 'Observed the requested check against its current output' }],
  }, {})
  const row = type => gate.report().find(row => row.check_type === type)
  return { s, gate, observe, review, row, save: () => ({ ...s.taskWork.snapshot(), acceptance: gate.snapshot() }) }
}
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const image = { mimeType: 'image/png', data: png }
const url = 'http://127.0.0.1:8111/app'
const dom = (bodyText, page = url) => ({ output: JSON.stringify({
  url: page, bodyText, visibleBodyText: bodyText, hasVisibleContent: true, emptyRoot: false,
}) })

test('explicit visual/interaction outcomes become pinned review types, ordinary requests do not', () => {
  const visual = 'Acceptance criteria: visual hierarchy, no overlap, responsive on mobile'
  const interactive = 'Click "Save" button shows "Saved"'
  assert.deepEqual(explicitOutcomeCriteria(visual).map(x => x.kind), ['visual_review'])
  assert.deepEqual(explicitOutcomeCriteria(interactive).map(x => x.kind), ['interaction_review'])
  assert.deepEqual(explicitOutcomeCriteria('Explain the source code and do not verify the rendering'), [])
  assert.deepEqual(explicitOutcomeCriteria('Fix an arithmetic regression; run npm test'), [])
  assert.deepEqual(explicitOutcomeCriteria('Fill the PDF, save answer.pdf and answer.png, and verify the layout'), [])
  assert.deepEqual(explicitOutcomeCriteria('Fill answer.pdf and verify the rendering').map(x => x.kind), ['visual_review'])
})

test('visual review cannot cite ordinary read, HTTP, or the wrong changed output; narrow/wide captures are required', () => {
  const t = makeGate('Acceptance criteria: index.html visual hierarchy, no overlap, responsive on mobile')
  const review = id => t.review('visual_review', id)
  t.observe('read_file', 'read', { path: 'index.html' }, { path: '/app/index.html', content: '<main></main>' })
  review('read')
  t.observe('http_request', 'http', {}, { status: 200 })
  review('http')
  const capture = (id, filename, width) => t.observe('inspect_visual_artifact', id, { path: filename }, {
    path: '/app/' + filename, renderer: 'chromium', width, height: 700, bytes: 100, image,
  })
  capture('other-wide', 'other.html', 1200)
  capture('other-narrow', 'other.html', 400)
  review('other-wide')
  assert.equal(t.row('visual_review').status, 'pending')
  capture('index-wide', 'index.html', 1200)
  review('index-wide')
  assert.equal(t.row('visual_review').status, 'pending')
  capture('index-narrow', 'index.html', 400)
  review('index-narrow')
  assert.equal(t.row('visual_review').status, 'passed')
  const restored = makeGate('Continue', ['index.html', 'other.html'], t.save())
  assert.equal(restored.row('visual_review').status, 'passed')
  restored.s.taskWork.mutation(['index.html'])
  restored.review('visual_review', 'index-narrow')
  assert.equal(restored.row('visual_review').status, 'pending')
})

test('visual review requires a genuine bound capture; a workspace preview screenshot needs the same local origin', () => {
  const t = makeGate('Acceptance criteria: visual hierarchy and no overlap')
  t.observe('inspect_visual_artifact', 'missing-image', { path: 'index.html' }, {
    path: '/app/index.html', renderer: 'chromium', bytes: 110, imageOmittedReason: 'exceeds limit',
  })
  t.review('visual_review', 'missing-image')
  t.observe('preview_start_server', 'start', {}, { url })
  t.observe('preview_screenshot', 'without-view', {}, { image })
  t.review('visual_review', 'without-view')
  t.observe('preview_screenshot', 'outside', {}, {
    image, verificationView: { url: 'https://example.com', hasVisibleContent: true, width: 1100, height: 700 },
  })
  t.review('visual_review', 'outside')
  assert.equal(t.row('visual_review').status, 'pending')
  t.observe('preview_screenshot', 'bound', {}, {
    image, verificationView: { url, hasVisibleContent: true, width: 1100, height: 700 },
  })
  t.review('visual_review', 'bound')
  assert.equal(t.row('visual_review').status, 'passed')
})

test('project HTML navigation keeps interaction evidence bound to the active preview origin and route', () => {
  const page = new URL('orders.html', url).href
  for (const [requested, observed, expected] of [
    ['./orders.html', page, 'passed'],
    ['./orders.html', url, 'pending'],
    ['./orders.html', 'http://127.0.0.1:8112/orders.html', 'pending'],
    ['./other.html', page, 'pending'],
    ['https://example.invalid/orders.html', page, 'pending'],
  ]) {
    const t = makeGate('Acceptance criteria: click "Save" button shows "Saved"')
    t.observe('preview_start_server', 'start', {}, { url })
    t.observe('preview_navigate', 'open', { url: requested }, { projectPreviewUrl: page })
    t.observe('preview_inspect_dom', 'before', {}, dom('Ready', observed))
    t.observe('preview_click', 'click', { selector: '#save' }, {
      output: JSON.stringify({ ok: true, selector: '#save', text: 'Save', url: observed }),
    })
    t.observe('preview_inspect_dom', 'after', {}, dom('Saved', observed))
    t.review('interaction_review', 'after')
    assert.equal(t.row('interaction_review').status, expected, observed)
  }
})

test('a successful HTTP response, click alone, wrong-route action or unrelated state change is not functional acceptance', () => {
  const t = makeGate('Acceptance criteria: click "Save" button shows "Saved"')
  t.observe('preview_start_server', 'start', {}, { url })
  t.observe('preview_inspect_dom', 'before', {}, dom('Ready'))
  const click = (id, actionUrl, label = 'Save') => t.observe('preview_click', id, { selector: '#save' }, {
    output: JSON.stringify({ ok: true, selector: '#save', text: label, url: actionUrl }),
  })
  click('other-page', url + '/other')
  t.observe('preview_inspect_dom', 'other-result', {}, dom('Saved'))
  t.review('interaction_review', 'other-result')
  assert.equal(t.row('interaction_review').status, 'pending')

  t.observe('preview_inspect_dom', 'ready', {}, dom('Ready'))
  click('click-only', url)
  t.review('interaction_review', 'click-only')
  t.observe('preview_inspect_dom', 'unrelated-clock', {}, dom('Ready: 12:01'))
  t.review('interaction_review', 'unrelated-clock')
  assert.equal(t.row('interaction_review').status, 'pending')

  t.observe('preview_inspect_dom', 'ready-again', {}, dom('Ready'))
  click('wrong-control', url, 'Cancel')
  t.observe('preview_inspect_dom', 'wrong-control-result', {}, dom('Saved'))
  t.review('interaction_review', 'wrong-control-result')
  assert.equal(t.row('interaction_review').status, 'pending')
  // Check a truly unrelated selector as well.
  t.gate.invalidate()
  t.observe('preview_start_server', 'start-new', {}, { url })
  t.observe('preview_inspect_dom', 'before-new', {}, dom('Ready'))
  t.observe('preview_click', 'cancel', { selector: '#cancel' }, {
    output: JSON.stringify({ ok: true, selector: '#cancel', text: 'Cancel', url }),
  })
  t.observe('preview_inspect_dom', 'cancel-result', {}, dom('Saved'))
  t.review('interaction_review', 'cancel-result')
  assert.equal(t.row('interaction_review').status, 'pending')

  t.observe('preview_inspect_dom', 'before-save', {}, dom('Ready'))
  click('save', url)
  t.observe('preview_inspect_dom', 'saved', {}, dom('Saved'))
  t.review('interaction_review', 'saved')
  assert.equal(t.row('interaction_review').status, 'passed')
  t.s.taskWork.mutation(['index.html'])
  t.review('interaction_review', 'saved')
  assert.equal(t.row('interaction_review').status, 'pending')
})

test('ambiguous functionality does not become objectively verified after arbitrary DOM change', () => {
  const t = makeGate('Acceptance criteria: verify the button interaction')
  t.observe('preview_start_server', 'start', {}, { url })
  t.observe('preview_inspect_dom', 'before', {}, dom('Ready'))
  t.observe('preview_click', 'click', { selector: '#go' }, {
    output: JSON.stringify({ ok: true, selector: '#go', text: 'Go', url }),
  })
  t.observe('preview_inspect_dom', 'after', {}, dom('Clock changed'))
  t.review('interaction_observation', 'after')
  assert.equal(t.row('interaction_observation').status, 'pending')
  assert.equal(t.gate.reviewPending(), false, 'ambiguous behavior must not force an impossible completion gate')
})
