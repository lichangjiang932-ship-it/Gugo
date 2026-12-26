import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import ChatMessages from '../src/pages/ChatSplit/ChatMessages.jsx'
import { ArtifactReferenceLinks } from '../src/pages/ChatSplit/chatMessages/ArtifactCards.jsx'
import MessageRow from '../src/pages/ChatSplit/chatMessages/MessageRow.jsx'
import { mergeServerSessionMessages } from '../src/store/sessionServerSync.js'
import { resolveDeliveryArtifacts } from '../src/lib/artifactReferences.js'
import { normalizeServerSessionSnapshot } from '../src/lib/turnClient/sessionSnapshot.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

const FINAL_ROUND_ARTIFACT = {
  id: 'final-docx',
  filename: 'final.docx',
  type: 'docx',
  url: '/api/artifacts/final.docx',
}
const FINAL_ROUND_LINK = '[final.docx](/api/artifacts/final.docx)'

async function renderReportReference(t, { observation, report = '已完成', meta = {} }) {
  const dom = setupDom()
  const element = document.getElementById('root')
  const root = createRoot(element)
  const opened = []
  const msg = {
    id: 'round-reference-message',
    role: 'assistant',
    content: `【Observation】${observation}\n【任务完成报告】\n${report}`,
    meta: {
      serverArtifacts: [FINAL_ROUND_ARTIFACT],
      serverDeliveryArtifactIds: [FINAL_ROUND_ARTIFACT.id],
      ...meta,
    },
  }
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  await act(async () => root.render(
    <MessageRow msg={msg} rowKey={msg.id} generatingMessageId="" lang="zh"
      onOpenArtifact={(artifact) => opened.push(artifact)} t={(key) => key} />,
  ))
  const click = (node) => act(async () => node.dispatchEvent(new dom.window.MouseEvent('click', {
    bubbles: true,
    cancelable: true,
  })))
  const toggle = () => click(element.querySelector('[data-testid="execution-toggle"]'))
  const ensureExpanded = async () => {
    const button = element.querySelector('[data-testid="execution-toggle"]')
    if (button?.getAttribute('aria-expanded') === 'false') await click(button)
  }
  return { element, opened, click, toggle, ensureExpanded }
}

test('normal assistant answers keep automatically generated file links collapsed, while authored links remain available', async (t) => {
  const dom = setupDom()
  const element = document.getElementById('root')
  const root = createRoot(element)
  const opened = []
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const receipts = [
    { id: 'script', path: 'D:/workspace/build_report.py', filename: 'build_report.py' },
    { id: 'render', path: 'D:/workspace/page-1.png', filename: 'page-1.png' },
  ]
  const render = async (content, verifiedLocalFiles) => act(async () => root.render(
    <MessageRow
      msg={{
        id: 'answer-files', role: 'assistant', content,
        meta: {
          serverTurnId: 'answer-files-test',
          serverArtifacts: [FINAL_ROUND_ARTIFACT],
          serverDeliveryArtifactIds: [FINAL_ROUND_ARTIFACT.id],
          verifiedLocalFiles,
        },
      }}
      rowKey="answer-files" generatingMessageId="" lang="en"
      onOpenArtifact={artifact => opened.push(artifact)} t={key => key}
    />
  ))
  await render('The requested report is ready: ' + FINAL_ROUND_LINK, receipts)
  const disclosure = element.querySelector('details[data-testid="artifact-reference-disclosure"]')
  assert.ok(disclosure)
  assert.equal(disclosure.open, false)
  assert.equal(element.querySelector('.chat-assistant-message > [data-testid="artifact-reference-links"]'), null)
  const inlineLink = element.querySelector('[data-testid="inline-artifact-link"]')
  assert.ok(inlineLink, 'authored final link remains outside the disclosure')
  assert.equal(inlineLink.closest('details'), null)
  assert.equal(disclosure.querySelectorAll('[data-testid="artifact-open-card"]').length, 2)
  const click = async node => act(async () => node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
  await click(inlineLink)
  assert.equal(opened.at(-1).directFile.url, FINAL_ROUND_ARTIFACT.url)
  await click(disclosure.querySelector('summary'))
  assert.equal(disclosure.open, true)
  const [scriptLink] = disclosure.querySelectorAll('[data-testid="artifact-open-card"]')
  assert.match(scriptLink.textContent, /build_report\.py/)
  await click(scriptLink)
  assert.equal(opened.at(-1).directFile.id, 'script')
  await click(disclosure.querySelector('summary'))
  assert.equal(disclosure.open, false)
  await render('The report is ready: ' + FINAL_ROUND_LINK, [])
  assert.equal(element.querySelector('[data-testid="artifact-reference-disclosure"]'), null, 'no empty disclosure')
  await render('The report is ready.', [])
  assert.equal(element.querySelector('[data-testid="artifact-reference-disclosure"]'), null)
  const finalFallback = element.querySelector('[data-testid="artifact-open-card"]')
  assert.ok(finalFallback, 'a real but unmentioned final file remains directly visible')
  assert.equal(finalFallback.closest('details'), null)
  await click(finalFallback)
  assert.equal(opened.at(-1).directFile.url, FINAL_ROUND_ARTIFACT.url)
  await render('The report is ready.', receipts)
  assert.equal(element.querySelectorAll('.chat-assistant-message > [data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]').length, 1, 'final selection stays visible while extra files are folded')
  assert.equal(element.querySelector('details[data-testid="artifact-reference-disclosure"]').open, false)
  await render('The report is ready: ' + FINAL_ROUND_LINK, receipts.slice(0, 1))
  assert.equal(element.querySelector('details[data-testid="artifact-reference-disclosure"]').open, false, 'even a lone helper stays folded if the answer already links the report')
  assert.equal(element.querySelector('.chat-assistant-message > [data-testid="artifact-reference-links"]'), null)
})

test('a selected file mentioned only in an Observation keeps a visible clickable fallback even when folded', async (t) => {
  const { element, opened, click, toggle } = await renderReportReference(t, {
    observation: `已生成 ${FINAL_ROUND_LINK}`,
  })
  assert.equal(element.querySelector('.chat-assistant-answer').textContent, '已完成')
  assert.equal(element.querySelector('[data-testid="execution-toggle"]').getAttribute('aria-expanded'), 'false')
  assert.equal(element.querySelector('[data-testid="agent-rounds"]'), null)
  const fallback = element.querySelector('[data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]')
  assert.ok(fallback, 'a link hidden in the steps cannot replace the top-level delivery link')
  assert.equal(fallback.closest('details'), null, 'selected delivery remains visible')
  await click(fallback)
  assert.equal(opened.length, 1)
  assert.equal(opened[0].messageId, 'round-reference-message')
  assert.equal(opened[0].directFile.url, FINAL_ROUND_ARTIFACT.url)
  await toggle()
  await toggle()
  assert.equal(element.querySelector('[data-testid="execution-toggle"]').getAttribute('aria-expanded'), 'false')
  assert.equal(element.querySelector('[data-testid="agent-rounds"]'), null)
  assert.ok(element.querySelector('[data-testid="artifact-open-card"]'), 'folding the steps again keeps the file reachable')
})

for (const [shape, observation] of [
  ['single-line Markdown', `已生成 ${FINAL_ROUND_LINK}`],
  ['single-line bare filename', '已生成 final.docx'],
  ['multiline body', `校验成功\n已生成 ${FINAL_ROUND_LINK}\n内容已核对`],
  ['first-line Markdown', `已生成 ${FINAL_ROUND_LINK}\n内容已核对`],
  ['long first-line Markdown', `${'内容已检查，'.repeat(14)}已生成 ${FINAL_ROUND_LINK}\n内容已核对`],
  ['sentence gist Markdown', `已生成 ${FINAL_ROUND_LINK}。内容已核对`],
  ['first-line bare filename', '已生成 final.docx\n内容已核对'],
  ['long first-line bare filename', `${'内容已检查，'.repeat(14)}已生成 final.docx\n内容已核对`],
  ['sentence gist bare filename', '已生成 final.docx。内容已核对'],
]) {
  test(`a ${shape} Observation opens its selected artifact from the expanded real MessageRow`, async (t) => {
    const { element, opened, click, ensureExpanded } = await renderReportReference(t, { observation })
    await ensureExpanded()
    const round = element.querySelector('[data-round-kind="observation"]')
    const links = round.querySelectorAll('[data-testid="inline-artifact-link"]')
    assert.equal(links.length, 1, 'the complete step reference renders once, not as blocked text or a clipped gist')
    assert.equal(round.querySelector('[data-testid="blocked-artifact-link"]'), null)
    assert.equal(links[0].textContent, 'final.docx')
    assert.equal(round.textContent.split('final.docx').length - 1, 1, 'the gist and body do not duplicate the reference')
    if (observation.includes('内容已核对')) assert.match(round.textContent, /内容已核对/)
    if (observation.startsWith('内容已检查')) {
      assert.match(round.textContent, new RegExp('内容已检查，'.repeat(14)), 'a linked opening line is not sliced at the gist limit')
    }
    await click(links[0])
    assert.equal(opened.length, 1)
    assert.equal(opened[0].messageId, 'round-reference-message')
    assert.equal(opened[0].directFile.id, FINAL_ROUND_ARTIFACT.id)
    assert.equal(opened[0].directFile.url, FINAL_ROUND_ARTIFACT.url)
  })
}

for (const report of [`已完成 ${FINAL_ROUND_LINK}`, '已完成 final.docx']) {
  test(`a visible report reference (${report.includes('](') ? 'Markdown' : 'bare filename'}) suppresses only the duplicate fallback`, async (t) => {
    const { element, opened, click, toggle } = await renderReportReference(t, {
      observation: `已生成 ${FINAL_ROUND_LINK}`,
      report,
    })
    assert.equal(element.querySelector('[data-testid="artifact-reference-links"]'), null)
    const link = element.querySelector('.chat-assistant-answer [data-testid="inline-artifact-link"]')
    assert.ok(link)
    await click(link)
    assert.equal(opened[0].directFile.url, FINAL_ROUND_ARTIFACT.url)
    await toggle()
    assert.equal(element.querySelector('[data-testid="artifact-reference-links"]'), null)
  })
}

for (const [selection, meta] of [
  ['absent', { serverDeliveryArtifactIds: undefined }],
  ['empty', { serverDeliveryArtifactIds: [] }],
  ['different artifact', {
    serverArtifacts: [FINAL_ROUND_ARTIFACT, { id: 'draft', filename: 'draft.docx', type: 'docx', url: '/api/artifacts/draft.docx' }],
    serverDeliveryArtifactIds: ['draft'],
  }],
]) {
  test(`expanded step links cannot expose an unselected managed file (${selection} selection)`, async (t) => {
    const { element, opened, click, ensureExpanded } = await renderReportReference(t, {
      observation: `文件结果\n${FINAL_ROUND_LINK}`,
      meta,
    })
    await ensureExpanded()
    const round = element.querySelector('[data-round-kind="observation"]')
    assert.equal(round.querySelector('[data-testid="inline-artifact-link"]'), null)
    assert.equal(round.querySelector('a[href*="final.docx"]'), null)
    const blocked = round.querySelector('[data-testid="blocked-artifact-link"]')
    assert.equal(blocked?.textContent, 'final.docx')
    await click(blocked)
    assert.equal(opened.length, 0)
    assert.equal([...element.querySelectorAll('[data-testid="artifact-open-card"]')]
      .some((node) => node.textContent.includes('final.docx')), false)
  })
}

test('expanded step local-file URLs and absolute paths still require a trusted receipt', async (t) => {
  const { element, opened, click, ensureExpanded } = await renderReportReference(t, {
    observation: '文件结果\n[final.docx](/api/local-files/verified/missing?turnId=round-turn)\n[本地文件](file:///D:/workspace/final.docx)',
    meta: { serverDeliveryArtifactIds: [] },
  })
  await ensureExpanded()
  const round = element.querySelector('[data-round-kind="observation"]')
  assert.equal(round.querySelectorAll('a').length, 0)
  const blocked = round.querySelector('[data-testid="blocked-artifact-link"]')
  const unverified = round.querySelector('[data-testid="unverified-local-path"]')
  assert.equal(blocked?.textContent, 'final.docx')
  assert.equal(unverified?.textContent, '本地文件')
  await click(blocked)
  await click(unverified)
  assert.equal(opened.length, 0)
})

test('a first-line local path with a trusted receipt opens the original file from the round', async (t) => {
  const filePath = 'D:\\workspace\\final.docx'
  const { element, opened, click, ensureExpanded } = await renderReportReference(t, {
    observation: `已生成 \`${filePath}\`\n内容已核对`,
    meta: {
      serverTurnId: 'round-turn',
      serverArtifacts: [],
      serverDeliveryArtifactIds: [],
      verifiedLocalFiles: [{ id: 'final-receipt', path: filePath, filename: 'final.docx', size: 128 }],
    },
  })
  await ensureExpanded()
  const links = element.querySelectorAll('[data-round-kind="observation"] [data-testid="inline-artifact-link"]')
  assert.equal(links.length, 1)
  assert.equal(links[0].textContent, filePath)
  await click(links[0])
  assert.equal(opened.length, 1)
  assert.equal(opened[0].directFile.path, filePath)
  assert.equal(opened[0].directFile.url, '/api/local-files/verified/final-receipt?turnId=round-turn')
})

test('delivery artifact filtering fails closed without a selection and preserves explicit final ids', () => {
  const artifacts = [
    { id: 'draft', filename: 'draft.py' },
    { id: 'preview', filename: 'preview.png' },
    { id: 'final', filename: 'report.pdf' },
  ]
  assert.deepEqual(resolveDeliveryArtifacts({ serverArtifacts: artifacts }), [])
  assert.deepEqual(resolveDeliveryArtifacts({
    serverArtifacts: artifacts,
    serverDeliveryArtifactIds: ['final', 'draft', 'missing', 'final'],
  }), [artifacts[2], artifacts[0]])
  assert.deepEqual(resolveDeliveryArtifacts({
    serverArtifacts: artifacts,
    serverDeliveryArtifactIds: [],
  }), [])

  const [merged] = mergeServerSessionMessages(
    [{
      id: 'delivery-message',
      role: 'assistant',
      content: 'done',
      meta: { serverDeliveryArtifactIds: ['draft'] },
    }],
    [{
      id: 'delivery-message',
      role: 'assistant',
      content: 'done',
      meta: { serverAuthoritative: true, serverDeliveryArtifactIds: [] },
    }],
  )
  assert.ok(Object.hasOwn(merged.meta, 'serverDeliveryArtifactIds'))
  assert.deepEqual(merged.meta.serverDeliveryArtifactIds, [])
})

test('failed and restored legacy turns never expose unselected intermediate artifacts', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const artifact = {
    id: 'legacy-helper',
    filename: 'render-preview.py',
    type: 'file',
    url: '/api/artifacts/legacy-helper',
  }
  const failed = {
    id: 'failed-with-helper',
    role: 'assistant',
    content: 'Task failed after creating [render-preview.py](/api/artifacts/legacy-helper).',
    timestamp: Date.now(),
    meta: { failed: true, serverArtifacts: [artifact] },
  }
  const restored = normalizeServerSessionSnapshot({
    complete: true,
    messages: [{
      id: 'legacy-restored:assistant',
      role: 'assistant',
      content: 'Legacy task created render-preview.py before it stopped.',
      createdAt: Date.now(),
      artifacts: [artifact],
      modelContext: { turnId: 'legacy-restored' },
    }],
  }).messages[0]

  try {
    for (const msg of [failed, restored]) {
      await act(async () => root.render(
        <MessageRow
          msg={msg}
          rowKey={msg.id}
          generatingMessageId=""
          lang="en"
          t={(key) => key}
        />,
      ))
      assert.equal(rootElement.querySelectorAll('[data-testid="artifact-open-card"]').length, 0)
      assert.equal(rootElement.querySelectorAll('[data-testid="inline-artifact-link"]').length, 0)
      assert.equal(rootElement.querySelector('[data-testid="artifact-reference-links"]'), null)
    }
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('generated file names follow the answer tone and open the right-pane payload', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const msg = {
    id: 'message-1',
    content: 'The calculator is ready.',
    meta: {
      serverArtifacts: [{ id: 'file-1', filename: 'calculator.html', type: 'html', url: '/api/artifacts/file-1' }],
      serverDeliveryArtifactIds: ['file-1'],
    },
  }
  const preview = { type: 'html', filename: 'generated.html', html: '<main>Calculator</main>' }

  try {
    await act(async () => root.render(<ArtifactReferenceLinks msg={msg} preview={preview} onOpen={(artifact) => opened.push(artifact)} />))
    const link = rootElement.querySelector('a[data-testid="artifact-open-card"]')
    assert.ok(link)
    assert.equal(link.closest('[data-artifact-surface]')?.getAttribute('data-artifact-surface'), 'delivery-links')
    assert.match(link.getAttribute('href'), /\/api\/artifacts\/file-1/)
    assert.match(link.textContent, /calculator\.html/)
    assert.doesNotMatch(link.className, /text-ember|bg-ember-soft/)
    assert.match(link.querySelector('.chat-output-file-name')?.className || '', /chat-output-file-name/)
    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    assert.equal(opened[0].directFile.filename, 'calculator.html')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('local file references show only trusted structured change badges', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const reference = {
    id: 'local-file:change-badge',
    identity: 'local-file-change-badge',
    filename: 'updated-page.html',
    path: 'D:\\workspace\\updated-page.html',
    url: '/api/local-files/verified/change-badge?turnId=change-badge-turn',
    verifiedLocalFile: true,
    changeStats: { additions: 12, deletions: 3 },
  }

  try {
    await act(async () => root.render(
      <ArtifactReferenceLinks
        msg={{ id: 'change-badge-message', content: 'The update is ready.' }}
        verifiedLocalFileReferences={[reference]}
      />,
    ))
    const additions = rootElement.querySelector('[data-testid="artifact-change-additions"]')
    const deletions = rootElement.querySelector('[data-testid="artifact-change-deletions"]')
    assert.equal(additions?.textContent, '+12')
    assert.equal(deletions?.textContent, '-3')
    assert.match(additions?.className || '', /text-success/)
    assert.match(deletions?.className || '', /text-danger/)

    await act(async () => root.render(
      <ArtifactReferenceLinks
        msg={{ id: 'invalid-change-badge-message', content: 'The update is ready.' }}
        verifiedLocalFileReferences={[{
          ...reference,
          changeStats: { additions: '12', deletions: 3 },
        }]}
      />,
    ))
    assert.equal(rootElement.querySelector('[data-testid="artifact-change-additions"]'), null)
    assert.equal(rootElement.querySelector('[data-testid="artifact-change-deletions"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('explicit empty delivery suppresses an artifactSource preview card below the message', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const msg = {
    id: 'empty-delivery-source',
    role: 'assistant',
    content: 'No file is intentionally delivered.',
    timestamp: Date.now(),
    meta: {
      artifactType: 'html',
      artifactTitle: 'Draft page',
      artifactSource: '<!doctype html><html><body>Draft</body></html>',
      serverArtifacts: [{ id: 'draft', filename: 'draft.html', type: 'html', url: '/api/artifacts/draft' }],
      serverDeliveryArtifactIds: [],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="en"
        t={(key) => key}
      />,
    ))
    assert.equal(rootElement.querySelectorAll('[data-testid="artifact-open-card"]').length, 0)
    assert.equal(rootElement.querySelector('[data-testid="artifact-reference-links"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an unselected managed artifact URL is rendered as text instead of a live draft link', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const msg = {
    id: 'unselected-managed-link',
    role: 'assistant',
    content: 'Draft: [draft.html](/api/artifacts/draft.html)',
    timestamp: Date.now(),
    meta: {
      serverArtifacts: [{ id: 'draft', filename: 'draft.html', type: 'html', url: '/api/artifacts/draft.html' }],
      serverDeliveryArtifactIds: [],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="en"
        t={(key) => key}
      />,
    ))
    assert.equal(rootElement.querySelector('a[href="/api/artifacts/draft.html"]'), null)
    assert.equal(rootElement.querySelector('[data-testid="blocked-artifact-link"]')?.textContent, 'draft.html')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an inline generated-file link keeps narration, opens the real file, and suppresses the duplicate card', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const msg = {
    id: 'inline-docx-message',
    role: 'assistant',
    content: '文档已经生成，可直接查看：[项目总结.docx](/api/artifacts/%E9%A1%B9%E7%9B%AE%E6%80%BB%E7%BB%93.docx)',
    timestamp: Date.now(),
    meta: {
      artifactType: 'docx',
      artifactTitle: '项目总结',
      serverArtifacts: [{ id: 'docx-1', filename: '项目总结.docx', type: 'docx', url: '/api/artifacts/%E9%A1%B9%E7%9B%AE%E6%80%BB%E7%BB%93.docx' }],
      serverDeliveryArtifactIds: ['docx-1'],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        isGenerating={false}
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))
    assert.match(rootElement.textContent, /文档已经生成，可直接查看/)
    assert.equal(rootElement.querySelectorAll('[data-testid="artifact-open-card"]').length, 0)
    const inlineLink = rootElement.querySelector('a[href*="api/artifacts"]')
    assert.ok(inlineLink)
    await act(async () => inlineLink.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.filename, '项目总结.docx')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a collapsed completed artifact keeps a localized summary, folded execution, and its file card', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const msg = {
    id: 'completed-artifact-message',
    role: 'assistant',
    content: '<!doctype html><html><body><h1>Calculator source</h1></body></html>',
    timestamp: Date.now(),
    meta: {
      streaming: false,
      toolCalls: [{
        id: 'write-calculator',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'calculator.html' }),
        result: JSON.stringify({ ok: true, path: 'calculator.html' }),
        status: 'success',
        textOffset: 0,
      }],
      serverArtifacts: [{ id: 'file-1', filename: 'calculator.html', type: 'html', url: '/api/artifacts/file-1' }],
      serverDeliveryArtifactIds: ['file-1'],
    },
  }
  const strings = {
    'chatMessages.artifactReadySingle': '任务已完成，{type} 文件已准备好：{filename}',
    'chatMessages.durationSeconds': '{seconds} 秒',
    'chatMessages.elapsed': '耗时 {value}',
  }
  const t = (key, vars = {}) => String(strings[key] || key).replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? `{${name}}`))

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId="newer-assistant-message"
        isGenerating
        lang="zh"
        t={t}
      />,
    ))
    assert.match(rootElement.textContent, /任务已完成，HTML 文件已准备好：calculator\.html/)
    assert.doesNotMatch(rootElement.textContent, /Server turn completed/)
    assert.match(rootElement.textContent, /calculator\.html/)
    assert.doesNotMatch(rootElement.textContent, /Calculator source/)
    const executionToggle = rootElement.querySelector('[data-testid="execution-toggle"]')
    assert.equal(executionToggle?.getAttribute('aria-expanded'), 'false')
    assert.equal(rootElement.querySelector('[data-testid="execution-content"]'), null)
    assert.ok(rootElement.querySelector('[data-testid="artifact-open-card"]'))
    await act(async () => executionToggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    assert.equal(executionToggle?.getAttribute('aria-expanded'), 'true')
    assert.ok(rootElement.querySelector('[data-testid="execution-content"]'))
    assert.ok(rootElement.querySelector('[data-testid="artifact-open-card"]'))
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('plain, bold, and inline-code filenames open persisted artifacts without duplicate cards', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const msg = {
    id: 'mixed-artifact-message',
    role: 'assistant',
    content: 'Ready: site.html, **report.docx**, `budget.xlsx`, and deck.pptx. missing.pdf was not created.',
    timestamp: Date.now(),
    meta: {
      serverArtifacts: [
        { id: 'html-1', filename: 'site.html', type: 'html', url: '/api/artifacts/html-1' },
        { id: 'docx-1', filename: 'report.docx', type: 'docx', url: '/api/artifacts/docx-1' },
        { id: 'xlsx-1', filename: 'budget.xlsx', type: 'xlsx', url: '/api/artifacts/xlsx-1' },
        { id: 'pptx-1', filename: 'deck.pptx', type: 'pptx', url: '/api/artifacts/pptx-1' },
        { id: 'pdf-1', filename: 'manual.pdf', type: 'pdf', url: '/api/artifacts/pdf-1' },
      ],
      serverDeliveryArtifactIds: ['html-1', 'docx-1', 'xlsx-1', 'pptx-1', 'pdf-1'],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="en"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))
    const inlineLinks = [...rootElement.querySelectorAll('[data-testid="inline-artifact-link"]')]
    assert.deepEqual(inlineLinks.map((link) => link.textContent), ['site.html', 'report.docx', 'budget.xlsx', 'deck.pptx'])
    assert.equal(rootElement.querySelectorAll('[data-testid="artifact-open-card"]').length, 1)
    assert.match(rootElement.querySelector('[data-testid="artifact-open-card"]').textContent, /manual\.pdf/)
    assert.match(rootElement.textContent, /missing\.pdf was not created/)
    assert.equal([...rootElement.querySelectorAll('a')].some((link) => link.textContent === 'missing.pdf'), false)

    const docxLink = inlineLinks.find((link) => link.textContent === 'report.docx')
    await act(async () => docxLink.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.filename, 'report.docx')
    assert.equal(opened[0].directFile.url, '/api/artifacts/docx-1')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('similar names and fenced-code filenames do not become inline artifact links', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const msg = {
    id: 'non-linkable-artifact-message',
    role: 'assistant',
    content: 'The old filename was website.html.\n\n```text\nsite.html\n```',
    timestamp: Date.now(),
    meta: {
      serverArtifacts: [{ id: 'html-1', filename: 'site.html', type: 'html', url: '/api/artifacts/html-1' }],
      serverDeliveryArtifactIds: ['html-1'],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="en"
        t={(key) => key}
      />,
    ))
    assert.equal(rootElement.querySelectorAll('[data-testid="inline-artifact-link"]').length, 0)
    assert.equal(rootElement.querySelectorAll('[data-testid="artifact-open-card"]').length, 1)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an unverified Windows path with spaces and Chinese keeps a managed-file fallback', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const msg = {
    id: 'windows-local-output-message',
    role: 'assistant',
    content: '已创建：D:\\本地 输出\\填写后 答题卡.pdf，并完成逐页检查。',
    timestamp: Date.now(),
    meta: {
      serverArtifacts: [{
        id: 'local-pdf-1',
        filename: '填写后 答题卡.pdf',
        type: 'pdf',
        url: '/api/artifacts/%E5%A1%AB%E5%86%99%E5%90%8E%20%E7%AD%94%E9%A2%98%E5%8D%A1.pdf',
      }],
      serverDeliveryArtifactIds: ['local-pdf-1'],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))
    assert.equal(rootElement.querySelector('[data-testid="inline-artifact-link"]'), null)
    assert.equal(rootElement.textContent.includes('D:\\本地 输出\\填写后 答题卡.pdf'), true)
    const fallback = rootElement.querySelector('[data-testid="artifact-open-card"]')
    assert.ok(fallback)
    await act(async () => fallback.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened[0].directFile.filename, '填写后 答题卡.pdf')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an inline-code Windows path cannot be impersonated by a same-named managed artifact', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const finalPath = 'D:\\workspace\\output\\final report.pdf'
  const draftPath = 'D:\\workspace\\drafts\\draft.pdf'
  const unknownPath = 'D:\\workspace\\private\\unknown.pdf'
  const msg = {
    id: 'windows-inline-code-output',
    role: 'assistant',
    content: `Final: \`${finalPath}\`. Draft: \`${draftPath}\`. Unknown: \`${unknownPath}\`.`,
    timestamp: Date.now(),
    meta: {
      serverArtifacts: [
        { id: 'final-pdf', filename: 'final report-2.pdf', title: 'final report.pdf', type: 'pdf', url: '/api/artifacts/final-pdf' },
        { id: 'draft-pdf', filename: 'draft.pdf', type: 'pdf', url: '/api/artifacts/draft-pdf' },
      ],
      serverDeliveryArtifactIds: ['final-pdf'],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="en"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))
    const links = [...rootElement.querySelectorAll('[data-testid="inline-artifact-link"]')]
    assert.equal(links.length, 0)
    const fallback = rootElement.querySelector('[data-testid="artifact-open-card"]')
    assert.ok(fallback)
    assert.equal([...rootElement.querySelectorAll('code')].some((code) => code.textContent === finalPath), true)
    assert.equal([...rootElement.querySelectorAll('code')].some((code) => code.textContent === draftPath), true)
    assert.equal([...rootElement.querySelectorAll('code')].some((code) => code.textContent === unknownPath), true)

    await act(async () => fallback.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.id, 'final-pdf')
    assert.equal(opened[0].directFile.filename, 'final report-2.pdf')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an explicit local-path Markdown link stays unverified without an exact local receipt', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const msg = {
    id: 'windows-local-markdown-link',
    role: 'assistant',
    content: '下载：[填写后 答题卡.pdf](<D:\\本地 输出\\填写后 答题卡.pdf>)',
    timestamp: Date.now(),
    meta: {
      serverArtifacts: [{
        id: 'local-pdf-markdown',
        filename: '填写后 答题卡.pdf',
        type: 'pdf',
        url: '/api/artifacts/%E5%A1%AB%E5%86%99%E5%90%8E%20%E7%AD%94%E9%A2%98%E5%8D%A1.pdf',
      }],
      serverDeliveryArtifactIds: ['local-pdf-markdown'],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))
    assert.equal(rootElement.querySelector('[data-testid="inline-artifact-link"]'), null)
    assert.ok(rootElement.querySelector('[data-testid="unverified-local-path"]'))
    const fallback = rootElement.querySelector('[data-testid="artifact-open-card"]')
    assert.ok(fallback)
    await act(async () => fallback.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened[0].directFile.filename, '填写后 答题卡.pdf')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a verified local-file receipt turns the full answer path into a real workbench link', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const turnId = 'verified-answer-path-turn'
  const filePath = 'D:\\交付 文件\\最终网站.html'
  const msg = {
    id: `${turnId}:assistant`,
    role: 'assistant',
    content: `已完成：${filePath}。`,
    timestamp: Date.now(),
    meta: {
      serverTurnId: turnId,
      verifiedLocalFiles: [{
        id: 'verified-answer-path-file',
        path: filePath,
        filename: '最终网站.html',
        size: 2048,
      }],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))

    const link = rootElement.querySelector('[data-testid="inline-artifact-link"]')
    assert.ok(link)
    assert.equal(link.textContent, filePath)
    assert.equal(
      link.getAttribute('href'),
      '/api/local-files/verified/verified-answer-path-file?turnId=verified-answer-path-turn',
    )
    assert.equal(rootElement.querySelector('[data-testid="artifact-open-card"]'), null)

    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.path, filePath)
    assert.equal(opened[0].directFile.filename, '最终网站.html')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a failed turn exposes its retained file as pending verification without upgrading it', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const turnId = 'retained-answer-path-turn'
  const filePath = 'D:\\交付 文件\\已保留网站.html'
  const msg = {
    id: `${turnId}:assistant`,
    role: 'assistant',
    content: `产物验证未完成，已修改文件保留在：${filePath}。`,
    timestamp: Date.now(),
    meta: {
      failed: true,
      serverTurnId: turnId,
      retainedLocalFiles: [{
        id: 'retained-answer-path-file',
        path: filePath,
        filename: '已保留网站.html',
        size: 1024,
        retainedAt: 123,
      }],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))

    const card = rootElement.querySelector('[data-testid="artifact-open-card"]')
    assert.ok(card, 'compact failure keeps the original pending file reachable')
    assert.equal(rootElement.querySelector('[data-testid="incomplete-task-notice"]').classList.contains('text-danger'), true)
    assert.equal(Boolean(rootElement.querySelector('[data-testid="incomplete-task-missing"]')), false)
    await act(async () => card.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.url, '/api/local-files/retained/retained-answer-path-file?turnId=retained-answer-path-turn')
    assert.equal(opened[0].retainedLocalFile, true)
    assert.equal(opened[0].verificationPending, true)
    assert.equal(opened[0].directFile.retainedLocalFile, true)
    assert.equal(opened[0].directFile.verificationPending, true)
    assert.equal(Object.hasOwn(opened[0].directFile, 'verifiedLocalFile'), false)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a verified output path stays selectable, copies literally, and supersedes its managed artifact', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const copied = []
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      ...dom.window.navigator,
      clipboard: { writeText: async (value) => copied.push(value) },
    },
  })
  const turnId = 'formal-local-output-turn'
  const filePath = 'E:\\果\\gallery.html'
  const managedArtifact = {
    id: 'managed-gallery',
    filename: 'gallery.html',
    type: 'html',
    url: '/api/artifacts/managed-gallery',
  }
  const msg = {
    id: `${turnId}:assistant`,
    role: 'assistant',
    content: `正式文件：${filePath}。`,
    timestamp: Date.now(),
    meta: {
      serverTurnId: turnId,
      serverArtifacts: [managedArtifact],
      serverDeliveryArtifactIds: [managedArtifact.id],
      verifiedLocalFiles: [{
        id: 'formal-gallery-receipt',
        path: filePath,
        filename: 'gallery.html',
        size: 2048,
        relatedArtifactIds: [managedArtifact.id],
      }],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))

    const link = rootElement.querySelector('[data-testid="inline-artifact-link"]')
    assert.ok(link)
    assert.equal(link.textContent, filePath)
    assert.match(link.getAttribute('href'), /\/api\/local-files\/verified\/formal-gallery-receipt/)
    assert.equal(rootElement.querySelectorAll('[data-testid="artifact-open-card"]').length, 0)

    const selection = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (node) => node === link }),
    }
    const originalGetSelection = dom.window.getSelection
    dom.window.getSelection = () => selection
    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 0, 'selecting link text must not open the preview')
    dom.window.getSelection = originalGetSelection

    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.path, filePath)

    const copyPath = rootElement.querySelector('[data-testid="copy-local-path"]')
    assert.ok(copyPath)
    await act(async () => {
      copyPath.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    assert.equal(copied.at(-1), filePath)
  } finally {
    await act(async () => root.unmount())
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
    else delete globalThis.navigator
    dom.window.close()
  }
})

test('copying a complete reply keeps rendered labels and removes markdown link targets', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const copied = []
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      ...dom.window.navigator,
      clipboard: { writeText: async (value) => copied.push(value) },
    },
  })
  const filePath = 'E:\\果\\gallery.html'
  const msg = {
    id: 'copy-clean-answer',
    role: 'assistant',
    content: `已完成：[${filePath}](http://127.0.0.1:5180/api/local-files/verified/receipt?turnId=copy)。`,
    timestamp: Date.now(),
    meta: { type: 'model_reply', modelName: 'test' },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        t={(key) => key}
      />,
    ))
    const copyReply = rootElement.querySelector('[data-testid="assistant-message-actions"] button')
    assert.ok(copyReply)
    await act(async () => {
      copyReply.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    assert.equal(copied.at(-1), `已完成：${filePath}。`)
    assert.doesNotMatch(copied.at(-1), /api\/local-files|\]\(/)
  } finally {
    await act(async () => root.unmount())
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
    else delete globalThis.navigator
    dom.window.close()
  }
})

test('absolute local paths require a complete path match before becoming clickable', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const turnId = 'verified-path-boundary-turn'
  const verifiedPath = 'D:\\a\\page.html'
  const wrongDirectory = 'E:\\wrong dir\\page.html'
  const extraSuffix = 'D:\\a\\page.html.bak'
  const msg = {
    id: `${turnId}:assistant`,
    role: 'assistant',
    content: `错误目录：${wrongDirectory}；备份：${extraSuffix}；正确：${verifiedPath}。`,
    timestamp: Date.now(),
    meta: {
      serverTurnId: turnId,
      verifiedLocalFiles: [{
        id: 'verified-path-boundary-file',
        path: verifiedPath,
        filename: 'page.html',
        size: 2048,
      }],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))

    const links = [...rootElement.querySelectorAll('[data-testid="inline-artifact-link"]')]
    assert.equal(links.length, 1)
    assert.equal(links[0].textContent, verifiedPath)
    assert.ok(rootElement.textContent.includes(wrongDirectory))
    assert.ok(rootElement.textContent.includes(extraSuffix))

    await act(async () => links[0].dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.path, verifiedPath)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('unverified local paths stay plain text instead of pretending to be clickable files', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const filePath = 'D:\\未验证\\missing.html'
  const msg = {
    id: 'unverified-answer-path',
    role: 'assistant',
    content: `未确认文件：${filePath}。 [missing.html](<${filePath}>)`,
    timestamp: Date.now(),
    meta: { serverTurnId: 'unverified-answer-path-turn' },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={() => assert.fail('an unverified path must not open the workbench')}
        t={(key) => key}
      />,
    ))

    assert.equal(rootElement.querySelector('[data-testid="inline-artifact-link"]'), null)
    assert.equal(rootElement.querySelectorAll('a').length, 0)
    const paths = [...rootElement.querySelectorAll('[data-testid="unverified-local-path"]')]
    assert.equal(paths.length, 2)
    assert.equal(paths[0].textContent, filePath)
    assert.equal(paths[1].textContent, 'missing.html')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a paused assistant message renders a camelCase directory request inline', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const authorizations = []
  const sessionId = 'paused-directory-session'
  const ownerScope = '["artifact-test-backend","directory-owner"]'
  const msg = {
    id: 'paused-directory-message',
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    meta: {
      paused: true,
      serverTurnId: 'turn-paused',
      serverLastSequence: 7,
      serverClarification: {
        requestType: 'directory',
        accessMode: 'read_write',
        suggestedPath: 'D:\\destok',
        purpose: '需要写入结果文件',
      },
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        sessionId={sessionId}
        recoveryOwnerScope={ownerScope}
        generatingMessageId=""
        lang="zh"
        onAuthorizeDirectoryRequest={(decision) => authorizations.push(decision)}
        t={(key) => key}
      />,
    ))

    const card = rootElement.querySelector('[data-testid="directory-request-card"]')
    assert.ok(card)
    assert.equal(card.querySelector('input').value, 'D:\\destok')
    assert.equal(card.querySelector('select').value, 'read_write')
    assert.equal(card.querySelector('select').disabled, true, 'chat grants stay bound to the requested mode')
    const grantButton = [...card.querySelectorAll('button')]
      .find((button) => button.textContent.includes('taskSteering.authorizeDirectory'))
    assert.ok(grantButton)
    assert.equal(grantButton.disabled, false)
    await act(async () => {
      grantButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    assert.equal(authorizations.length, 1)
    assert.equal(authorizations[0].message, msg)
    assert.equal(authorizations[0].sessionId, sessionId)
    assert.equal(authorizations[0].ownerScope, ownerScope)
    assert.equal(authorizations[0].message.meta.serverLastSequence, 7)
    assert.equal(authorizations[0].authorizationScope, 'session')
    assert.equal(authorizations[0].signal.aborted, false)
    assert.deepEqual({
      path: authorizations[0].path,
      accessMode: authorizations[0].accessMode,
    }, {
      path: 'D:\\destok',
      accessMode: 'read_write',
    })
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an inline directory request without a complete owner/session/pause scope cannot authorize', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const authorizations = []
  const validScope = { sessionId: 'paused-directory-session', ownerScope: '["artifact-test-backend","directory-owner"]', sequence: 7 }
  const missingScopes = [
    { label: 'missing owner', ownerScope: undefined },
    { label: 'missing session', sessionId: undefined },
    { label: 'missing pause sequence', sequence: undefined },
    { label: 'negative pause sequence', sequence: -1 },
    { label: 'non-numeric pause sequence', sequence: '7' },
  ]

  try {
    for (const missing of missingScopes) {
      const scope = { ...validScope, ...missing }
      const msg = {
        id: `directory-${missing.label}`, role: 'assistant', content: '', timestamp: Date.now(),
        meta: {
          paused: true, serverTurnId: 'turn-paused', serverLastSequence: scope.sequence,
          serverClarification: {
            requestType: 'directory', accessMode: 'read_write', suggestedPath: 'D:\\destok',
            purpose: 'Keep the directory request visible without granting an unbound action.',
          },
        },
      }
      await act(async () => root.render(
        <MessageRow
          msg={msg}
          rowKey={msg.id}
          sessionId={scope.sessionId}
          recoveryOwnerScope={scope.ownerScope}
          generatingMessageId=""
          lang="zh"
          onAuthorizeDirectoryRequest={(decision) => authorizations.push(decision)}
          t={(key) => key}
        />,
      ))
      const card = rootElement.querySelector('[data-testid="directory-request-card"]')
      assert.ok(card, missing.label)
      const grantButton = [...card.querySelectorAll('button')]
        .find((button) => button.textContent.includes('taskSteering.authorizeDirectory'))
      assert.equal(grantButton?.disabled, true, missing.label)
      assert.equal(card.querySelector('input').disabled, true, missing.label)
      await act(async () => {
        grantButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      })
      assert.equal(authorizations.length, 0, missing.label)
    }
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a paused server snapshot survives stale local metadata and renders its inline directory card', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const [msg] = mergeServerSessionMessages(
    [{
      id: 'turn-paused:assistant',
      role: 'assistant',
      content: 'Please choose and authorize a directory so this task can continue.',
      timestamp: 1,
      meta: {
        streaming: true,
        serverTurnId: 'turn-paused',
        serverLastSequence: 6,
        serverConnectionState: 'connected',
        serverClarification: null,
      },
    }],
    [{
      id: 'turn-paused:assistant',
      role: 'assistant',
      content: 'Please choose and authorize a directory so this task can continue.',
      timestamp: 1,
      meta: {
        streaming: false,
        paused: true,
        serverTurnId: 'turn-paused',
        serverLastSequence: 7,
        serverConnectionState: 'paused',
        serverClarification: {
          request_type: 'directory',
          access_mode: 'read_write',
          suggested_path: 'D:\\destok',
          purpose: 'Write the completed PDF and PNG preview.',
        },
      },
    }],
  )

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="en"
        onAuthorizeDirectoryRequest={() => {}}
        t={(key) => key}
      />,
    ))

    const card = rootElement.querySelector('[data-testid="directory-request-card"]')
    assert.ok(card)
    assert.equal(card.querySelector('input').value, 'D:\\destok')
    assert.equal(card.querySelector('select').value, 'read_write')
    assert.match(card.textContent, /Write the completed PDF and PNG preview\./)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a verified local edit turns the final inline-code filename into a workbench link', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const path = 'D:\\workspace\\qa-second-revision-test.html'
  const source = '<!doctype html><html><head><title>Updated</title></head><body><h1>Updated</h1></body></html>'
  const editCall = {
    id: 'edit-local-page',
    name: 'edit_file',
    arguments: JSON.stringify({ path }),
    result: JSON.stringify({ ok: true, path, changes: [{ path, additions: 1, deletions: 1 }] }),
    status: 'success',
    textOffset: 0,
  }
  const readCall = {
    id: 'verify-local-page',
    name: 'read_file',
    arguments: JSON.stringify({ path }),
    result: JSON.stringify({
      ok: true,
      path,
      content: source,
      offset: 0,
      returnedLines: 1,
      totalLines: 1,
    }),
    status: 'success',
    textOffset: 0,
  }
  const baseMessage = {
    id: 'verified-local-edit-message',
    role: 'assistant',
    content: '已原地更新 `qa-second-revision-test.html`。',
    timestamp: Date.now(),
    meta: { toolCalls: [editCall, readCall] },
  }

  const renderMessage = async (msg) => act(async () => root.render(
    <MessageRow
      msg={msg}
      rowKey={msg.id}
      generatingMessageId=""
      lang="zh"
      onOpenArtifact={(artifact) => opened.push(artifact)}
      t={(key) => key}
    />,
  ))

  try {
    await renderMessage(baseMessage)
    const link = rootElement.querySelector('[data-testid="inline-artifact-link"]')
    assert.ok(link)
    assert.match(link.textContent, /qa-second-revision-test\.html/)
    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].preview.filename, 'qa-second-revision-test.html')
    assert.equal(opened[0].preview.path, path)
    assert.equal(opened[0].content, source)

    await renderMessage({
      ...baseMessage,
      id: 'unverified-local-edit-message',
      meta: { toolCalls: [editCall] },
    })
    assert.equal(rootElement.querySelector('[data-testid="inline-artifact-link"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a verified relative path in inline code and an explicit relative link open the real file', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const turnId = 'relative-path-turn'
  const fileId = 'local-file-relative'
  const path = 'D:\\workspace\\docs\\GPT-6-Astra-Introduction.md'
  const renderMessage = async (content) => act(async () => root.render(
    <MessageRow
      msg={{
        id: `${fileId}-message`,
        role: 'assistant',
        content,
        timestamp: Date.now(),
        meta: {
          serverTurnId: turnId,
          verifiedLocalFiles: [{
            id: fileId,
            path,
            filename: 'GPT-6-Astra-Introduction.md',
            size: 1799,
            verifiedAt: Date.now(),
          }],
        },
      }}
      rowKey={`${fileId}-message`}
      generatingMessageId=""
      lang="zh"
      onOpenArtifact={(artifact) => opened.push(artifact)}
      t={(key) => key}
    />,
  ))

  try {
    await renderMessage('已生成 `docs/GPT-6-Astra-Introduction.md`，可直接打开。')
    const inlineLink = rootElement.querySelector('[data-testid="inline-artifact-link"]')
    assert.ok(inlineLink, 'an inline-code relative path resolves against the verified receipt')
    assert.equal(inlineLink.textContent, 'docs/GPT-6-Astra-Introduction.md')
    assert.match(inlineLink.getAttribute('href'), /^\/api\/local-files\/verified\//)
    assert.equal(rootElement.querySelector('[data-testid="blocked-artifact-link"]'), null)
    await act(async () => inlineLink.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.id, fileId)
    assert.equal(opened[0].directFile.path, path)

    await renderMessage('路径：[docs/GPT-6-Astra-Introduction.md](docs/GPT-6-Astra-Introduction.md)')
    const markdownLink = rootElement.querySelector('[data-testid="inline-artifact-link"]')
    assert.ok(markdownLink, 'an explicit relative Markdown link resolves to the same trusted file')
    assert.equal(markdownLink.getAttribute('href'), `/api/local-files/verified/${fileId}?turnId=${turnId}`)
    await act(async () => markdownLink.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 2)
    assert.equal(opened[1].directFile.path, path)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an ambiguous relative path never links to one of several same-suffix verified files', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const renderMessage = async () => act(async () => root.render(
    <MessageRow
      msg={{
        id: 'ambiguous-relative-message',
        role: 'assistant',
        content: '已生成 `docs/report.md`。',
        timestamp: Date.now(),
        meta: {
          serverTurnId: 'ambiguous-relative-turn',
          verifiedLocalFiles: [
            { id: 'local-file-a', path: 'D:\\workspace\\a\\docs\\report.md', filename: 'report.md', verifiedAt: Date.now() },
            { id: 'local-file-b', path: 'D:\\workspace\\b\\docs\\report.md', filename: 'report.md', verifiedAt: Date.now() },
          ],
        },
      }}
      rowKey="ambiguous-relative-message"
      generatingMessageId=""
      lang="zh"
      onOpenArtifact={() => {}}
      t={(key) => key}
    />,
  ))

  try {
    await renderMessage()
    assert.equal(rootElement.querySelector('[data-testid="inline-artifact-link"]'), null)
    assert.equal(rootElement.querySelectorAll('[data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]').length, 2)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an inline link to a managed snapshot superseded by the verified local file opens the local file', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const managedId = 'managed-guide'
  const localId = 'local-file-guide'
  const path = 'D:\\workspace\\guide.html'
  const href = '/api/artifacts/guide.html'

  try {
    await act(async () => root.render(
      <MessageRow
        msg={{
          id: 'superseded-artifact-link-message',
          role: 'assistant',
          content: `已生成。\n\n[打开《核验指南》]( ${href} )`,
          timestamp: Date.now(),
          meta: {
            serverTurnId: 'superseded-artifact-link-turn',
            serverArtifacts: [{ id: managedId, filename: 'guide.html', title: 'Guide', type: 'html', url: href }],
            serverDeliveryArtifactIds: [managedId],
            verifiedLocalFiles: [{
              id: localId,
              filename: 'guide.html',
              path,
              relatedArtifactIds: [managedId],
              verifiedAt: Date.now(),
            }],
          },
        }}
        rowKey="superseded-artifact-link-message"
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))
    assert.equal(rootElement.querySelector('[data-testid="blocked-artifact-link"]'), null)
    const link = rootElement.querySelector('[data-testid="inline-artifact-link"]')
    assert.ok(link, 'the model-written snapshot link resolves to the verified local file')
    assert.equal(link.textContent, '打开《核验指南》')
    assert.match(link.getAttribute('href'), /^\/api\/local-files\/verified\//)
    assert.equal(rootElement.querySelector('[data-testid="artifact-open-card"]'), null, 'the inline link replaces the duplicate card')
    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.id, localId)
    assert.equal(opened[0].directFile.path, path)

    await act(async () => root.render(
      <MessageRow
        msg={{
          id: 'unrelated-artifact-link-message',
          role: 'assistant',
          content: `已生成。\n\n[打开《核验指南》]( ${href} )`,
          timestamp: Date.now(),
          meta: {
            serverTurnId: 'unrelated-artifact-link-turn',
            serverArtifacts: [{ id: managedId, filename: 'guide.html', title: 'Guide', type: 'html', url: href }],
            serverDeliveryArtifactIds: [],
            verifiedLocalFiles: [{
              id: localId,
              filename: 'guide.html',
              path,
              verifiedAt: Date.now(),
            }],
          },
        }}
        rowKey="unrelated-artifact-link-message"
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))
    assert.ok(rootElement.querySelector('[data-testid="blocked-artifact-link"]'), 'without a persisted association the snapshot link stays blocked')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a verified original file supersedes the immutable artifact snapshot from the same write', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const path = 'D:\\workspace\\qa-second-revision-test.html'
  const currentSource = '<!doctype html><title>Current</title><h1>Your AI Workspace, Runs Locally</h1>'
  const msg = {
    id: 'local-file-supersedes-snapshot',
    role: 'assistant',
    content: '已交付：`qa-second-revision-test.html`。',
    timestamp: Date.now(),
    meta: {
      serverArtifacts: [{
        id: 'stale-managed-snapshot',
        filename: 'qa-second-revision-test.html',
        type: 'html',
        url: '/api/artifacts/qa-second-revision-test.html',
      }],
      serverDeliveryArtifactIds: ['stale-managed-snapshot'],
      toolCalls: [{
        id: 'write-original-file',
        name: 'write_file',
        arguments: JSON.stringify({ path, content: '<h1>Original snapshot</h1>' }),
        result: JSON.stringify({
          ok: true,
          path,
          artifactId: 'stale-managed-snapshot',
          artifacts: [{
            id: 'stale-managed-snapshot',
            filename: 'qa-second-revision-test.html',
            url: '/api/artifacts/qa-second-revision-test.html',
          }],
        }),
        status: 'success',
        textOffset: 0,
      }, {
        id: 'read-current-file',
        name: 'read_file',
        arguments: JSON.stringify({ path }),
        result: JSON.stringify({
          ok: true,
          path,
          content: currentSource,
          offset: 0,
          returnedLines: 1,
          totalLines: 1,
        }),
        status: 'success',
        textOffset: 0,
      }],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))

    const inlineLinks = [...rootElement.querySelectorAll('[data-testid="inline-artifact-link"]')]
    assert.equal(inlineLinks.length, 1)
    assert.match(inlineLinks[0].getAttribute('href'), /__local-file-reference__/)
    assert.equal(rootElement.querySelectorAll('[data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]').length, 0)
    await act(async () => inlineLinks[0].dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].content, currentSource)
    assert.equal(opened[0].preview.path, path)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('same-named verified local files require an exact path and open the matching file', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const firstPath = 'D:\\workspace\\first\\index.html'
  const secondPath = 'D:\\workspace\\second\\index.html'
  const firstSource = '<h1>First</h1>'
  const secondSource = '<h1>Second</h1>'
  const writeRead = (id, path, content) => ([
    {
      id: `write-${id}`,
      name: 'write_file',
      arguments: JSON.stringify({ path, content }),
      result: JSON.stringify({
        ok: true,
        path,
        changes: [{ path, additions: 1, deletions: 0 }],
      }),
      status: 'success',
      textOffset: 0,
    },
    {
      id: `read-${id}`,
      name: 'read_file',
      arguments: JSON.stringify({ path }),
      result: JSON.stringify({
        ok: true,
        path,
        content,
        offset: 0,
        returnedLines: 1,
        totalLines: 1,
      }),
      status: 'success',
      textOffset: 0,
    },
  ])
  const toolCalls = [
    ...writeRead('first', firstPath, firstSource),
    ...writeRead('second', secondPath, secondSource),
  ]
  const renderMessage = async (id, content) => act(async () => root.render(
    <MessageRow
      msg={{ id, role: 'assistant', content, timestamp: Date.now(), meta: { toolCalls } }}
      rowKey={id}
      generatingMessageId=""
      lang="zh"
      onOpenArtifact={(artifact) => opened.push(artifact)}
      t={(key) => key}
    />,
  ))

  try {
    await renderMessage('same-name-exact-path', `已更新 ${secondPath}。`)
    const exactLinks = [...rootElement.querySelectorAll('[data-testid="inline-artifact-link"]')]
    assert.equal(exactLinks.length, 1)
    assert.match(exactLinks[0].textContent, /D:\\workspace\\second\\index\.html/)
    await act(async () => exactLinks[0].dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].preview.path, secondPath)
    assert.equal(opened[0].content, secondSource)
    const exactFallbacks = [...rootElement.querySelectorAll('[data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]')]
    assert.equal(exactFallbacks.length, 1)
    assert.match(exactFallbacks[0].getAttribute('title'), /D:\\workspace\\first\\index\.html|index\.html/)

    await renderMessage('same-name-ambiguous-basename', '已更新 index.html。')
    assert.equal(rootElement.querySelector('[data-testid="inline-artifact-link"]'), null)
    assert.equal(rootElement.querySelectorAll('[data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]').length, 2)
    assert.equal(opened.length, 1)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('restored verified local files keep a clickable fallback when the answer omits the filename', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const turnId = 'restored-local-file-turn'
  const filePath = 'D:\\workspace\\exports\\项目总结.docx'
  const restored = normalizeServerSessionSnapshot({
    complete: true,
    messages: [{
      id: `${turnId}:assistant`,
      role: 'assistant',
      content: '文件已经按要求生成并验证完成。',
      createdAt: Date.now(),
      modelContext: {
        turnId,
        verifiedLocalFiles: [{
          id: 'verified-docx-1',
          path: filePath,
          filename: '项目总结.docx',
          size: 4096,
        }],
      },
    }],
  }).messages[0]

  try {
    await act(async () => root.render(
      <MessageRow
        msg={restored}
        rowKey={restored.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))

    assert.deepEqual(restored.meta.verifiedLocalFiles, [{
      id: 'verified-docx-1',
      path: filePath,
      filename: '项目总结.docx',
      size: 4096,
    }])
    const link = rootElement.querySelector('[data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]')
    assert.ok(link)
    assert.match(link.textContent, /项目总结\.docx/)
    assert.match(link.getAttribute('href'), /\/api\/local-files\/verified\/verified-docx-1\?turnId=restored-local-file-turn/)
    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))

    assert.equal(opened.length, 1)
    assert.deepEqual(opened[0].directFile, {
      id: 'verified-docx-1',
      filename: '项目总结.docx',
      title: '项目总结.docx',
      type: 'docx',
      url: '/api/local-files/verified/verified-docx-1?turnId=restored-local-file-turn',
      path: filePath,
      size: 4096,
      summary: '4096 bytes',
    })
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a filename hidden in collapsed execution does not suppress the visible verified-file fallback', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const turnId = 'collapsed-execution-file-turn'
  const filePath = 'D:\\workspace\\exports\\hidden-report.pdf'
  const beforeTool = `已生成 ${filePath}。\n\n`
  const msg = {
    id: `${turnId}:assistant`,
    role: 'assistant',
    content: `${beforeTool}更新完成。`,
    timestamp: Date.now(),
    meta: {
      serverTurnId: turnId,
      verifiedLocalFiles: [{
        id: 'hidden-report-receipt',
        path: filePath,
        filename: 'hidden-report.pdf',
        size: 128,
      }],
      toolCalls: [{
        id: 'write-hidden-report',
        name: 'write_file',
        arguments: JSON.stringify({ path: filePath }),
        result: JSON.stringify({ ok: true, path: filePath }),
        status: 'success',
        textOffset: beforeTool.length,
      }],
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        generatingMessageId=""
        lang="zh"
        t={(key) => key}
      />,
    ))

    const disclosure = rootElement.querySelector('[data-testid="execution-toggle"]')
    assert.equal(disclosure?.getAttribute('aria-expanded'), 'true')
    await act(async () => disclosure.click())
    assert.equal(disclosure.getAttribute('aria-expanded'), 'false')
    assert.equal(rootElement.querySelector('[data-testid="inline-artifact-link"]'), null)
    const fallback = rootElement.querySelector('[data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]')
    assert.ok(fallback)
    assert.match(fallback.textContent, /hidden-report\.pdf/)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('legacy snapshots recover a selected successful tool artifact as a clickable file', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const turnId = 'legacy-clickable-file'
  const restored = normalizeServerSessionSnapshot({
    complete: true,
    messages: [{
      id: `${turnId}:assistant`,
      role: 'assistant',
      content: '网页已经生成完成。',
      createdAt: Date.now(),
      modelContext: {
        turnId,
        deliveryArtifactIds: ['legacy-final-html'],
        toolTrace: [{
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'legacy-write-html',
            type: 'function',
            function: { name: 'write_file', arguments: '{}' },
          }],
        }, {
          role: 'tool',
          tool_call_id: 'legacy-write-html',
          name: 'write_file',
          content: JSON.stringify({
            ok: true,
            artifactId: 'legacy-final-html',
            filename: '旧版页面.html',
            type: 'html',
            url: '/api/artifacts/legacy-final-html',
          }),
        }],
      },
    }],
  }).messages[0]

  try {
    await act(async () => root.render(
      <MessageRow
        msg={restored}
        rowKey={restored.id}
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))

    const link = rootElement.querySelector('[data-testid="artifact-reference-links"] [data-testid="artifact-open-card"]')
    assert.ok(link)
    assert.match(link.textContent, /旧版页面\.html/)
    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.id, 'legacy-final-html')
    assert.equal(opened[0].directFile.url, '/api/artifacts/legacy-final-html')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('follow-up turns resolve inline hyperlinks to earlier verified session files without duplicating cards or weakening security', async () => {
  const dom = setupDom()
  globalThis.localStorage = dom.window.localStorage
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0)
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const pptPath = 'D:\\destok\\your-model-atelier(1)\\Gugo-task-verification-hardening\\信息与计算科学-大三寒假实习推荐方案.pptx'
  const docxPath = 'D:\\destok\\your-model-atelier(1)\\Gugo-task-verification-hardening\\信息与计算科学-大三寒假实习推荐方案.docx'
  const messages = [
    {
      id: 'turn-docx:assistant',
      role: 'assistant',
      content: '文档已完成。',
      timestamp: 1,
      meta: {
        serverTurnId: 'turn-docx',
        serverArtifacts: [{ id: 'unselected-draft', filename: 'draft.html', type: 'html', url: '/api/artifacts/unselected-draft.html' }],
        serverDeliveryArtifactIds: [],
        verifiedLocalFiles: [{ id: 'receipt-docx', path: docxPath, filename: '信息与计算科学-大三寒假实习推荐方案.docx', size: 25518 }],
      },
    },
    {
      id: 'turn-pptx:assistant',
      role: 'assistant',
      content: 'PPT 已完成。',
      timestamp: 2,
      meta: {
        serverTurnId: 'turn-pptx',
        verifiedLocalFiles: [{ id: 'receipt-pptx', path: pptPath, filename: '信息与计算科学-大三寒假实习推荐方案.pptx', size: 58603 }],
      },
    },
    {
      id: 'turn-followup:user',
      role: 'user',
      content: 'ok，不错，现在你把文件指出来以超链接形式展现',
      timestamp: 3,
    },
    {
      id: 'turn-followup:assistant',
      role: 'assistant',
      content: [
        '两个文件都在项目工作目录下，点击可直接打开：',
        '',
        `[信息与计算科学-大三寒假实习推荐方案.pptx（演示文稿，13 页）](${pptPath})`,
        '',
        `[信息与计算科学-大三寒假实习推荐方案.docx（Word 详述版，10 节）](${docxPath})`,
        '',
        '相对链接：[打开 PPT](./信息与计算科学-大三寒假实习推荐方案.pptx)',
        '',
        '未授权路径：[私密文件](C:\\Windows\\System32\\drivers\\etc\\hosts)',
        '',
        '未交付草稿：[draft.html](/api/artifacts/unselected-draft.html)',
      ].join('\n'),
      timestamp: 4,
      meta: {
        serverTurnId: 'turn-followup',
        serverArtifacts: [],
        serverDeliveryArtifactIds: [],
        verifiedLocalFiles: [],
        retainedLocalFiles: [],
      },
    },
  ]

  try {
    await act(async () => root.render(
      <ChatMessages
        messages={messages}
        sessionId="followup-session"
        onOpenArtifact={(artifact) => opened.push(artifact)}
      />,
    ))
    const followupRow = rootElement.querySelector('#message-turn-followup\\:assistant')
    assert.ok(followupRow)
    const links = [...followupRow.querySelectorAll('[data-testid="inline-artifact-link"]')]
    assert.equal(links.length, 3)
    assert.equal(links[0].textContent, '信息与计算科学-大三寒假实习推荐方案.pptx（演示文稿，13 页）')
    assert.equal(links[0].getAttribute('href'), '/api/local-files/verified/receipt-pptx?turnId=turn-pptx')
    assert.equal(links[1].textContent, '信息与计算科学-大三寒假实习推荐方案.docx（Word 详述版，10 节）')
    assert.equal(links[1].getAttribute('href'), '/api/local-files/verified/receipt-docx?turnId=turn-docx')
    assert.equal(links[2].textContent, '打开 PPT')
    assert.equal(links[2].getAttribute('href'), '/api/local-files/verified/receipt-pptx?turnId=turn-pptx')
    assert.equal(followupRow.querySelector('[data-testid="artifact-open-card"]'), null, 'follow-up must not duplicate bottom delivery cards')
    assert.equal(followupRow.querySelector('[data-testid="unverified-local-path"]')?.textContent, '私密文件')
    assert.equal(followupRow.querySelector('[data-testid="blocked-artifact-link"]')?.textContent, 'draft.html')

    await act(async () => links[0].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    await act(async () => links[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened.length, 2)
    assert.equal(opened[0].directFile.path, pptPath)
    assert.equal(opened[1].directFile.path, docxPath)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('Windows paths with balanced parentheses suppress duplicate cards and stay intact when unverified', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const verifiedPath = 'D:\\destok\\your-model-atelier(1)\\Gugo\\方案.pptx'
  const unverifiedPath = 'D:\\destok\\your-model-atelier(1)\\Gugo\\missing.pptx'

  try {
    await act(async () => root.render(
      <MessageRow
        msg={{
          id: 'parens-path-message',
          role: 'assistant',
          content: `可打开：[方案.pptx（13 页）](${verifiedPath})；未验证：${unverifiedPath}`,
          timestamp: Date.now(),
          meta: {
            serverTurnId: 'parens-path-turn',
            verifiedLocalFiles: [{ id: 'parens-ppt', path: verifiedPath, filename: '方案.pptx', size: 1234 }],
          },
        }}
        rowKey="parens-path-message"
        generatingMessageId=""
        lang="zh"
        t={(key) => key}
      />,
    ))
    const link = rootElement.querySelector('[data-testid="inline-artifact-link"]')
    assert.ok(link)
    assert.equal(link.textContent, '方案.pptx（13 页）')
    assert.equal(rootElement.querySelector('[data-testid="artifact-open-card"]'), null)
    const unverified = rootElement.querySelector('[data-testid="unverified-local-path"]')
    assert.equal(unverified?.textContent, unverifiedPath)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('read-verified referencedLocalFiles resolve explicit hyperlinks without adding delivery cards or linking casual bare filenames', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const opened = []
  const pptPath = 'D:\\destok\\your-model-atelier(1)\\Gugo\\report.pptx'
  const pkgPath = 'D:\\destok\\your-model-atelier(1)\\Gugo\\package.json'

  try {
    await act(async () => root.render(
      <MessageRow
        msg={{
          id: 'referenced-files-message',
          role: 'assistant',
          content: [
            `请查看：[演示文稿（13 页）](${pptPath}) 或 [直接打开](./report.pptx)。`,
            '另外我检查了 package.json 的配置，没有改动。',
          ].join('\n\n'),
          timestamp: Date.now(),
          meta: {
            serverTurnId: 'referenced-files-turn',
            verifiedLocalFiles: [],
            retainedLocalFiles: [],
            referencedLocalFiles: [
              { id: 'ref-ppt', path: pptPath, filename: 'report.pptx', size: 4096 },
              { id: 'ref-pkg', path: pkgPath, filename: 'package.json', size: 512 },
            ],
          },
        }}
        rowKey="referenced-files-message"
        generatingMessageId=""
        lang="zh"
        onOpenArtifact={(artifact) => opened.push(artifact)}
        t={(key) => key}
      />,
    ))
    const links = [...rootElement.querySelectorAll('[data-testid="inline-artifact-link"]')]
    assert.equal(links.length, 2)
    assert.equal(links[0].textContent, '演示文稿（13 页）')
    assert.equal(links[0].getAttribute('href'), '/api/local-files/referenced/ref-ppt?turnId=referenced-files-turn')
    assert.equal(links[1].textContent, '直接打开')
    assert.equal(links[1].getAttribute('href'), '/api/local-files/referenced/ref-ppt?turnId=referenced-files-turn')
    assert.equal(rootElement.querySelector('[data-testid="artifact-reference-links"]'), null)
    assert.equal(rootElement.querySelector('[data-testid="artifact-open-card"]'), null)
    assert.equal([...rootElement.querySelectorAll('a')].some((node) => node.textContent.includes('package.json')), false)

    await act(async () => links[0].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.path, pptPath)
    assert.equal(opened[0].directFile.url, '/api/local-files/referenced/ref-ppt?turnId=referenced-files-turn')
    assert.equal(opened[0].directFile.referencedLocalFile, true)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('paused non-directory clarification renders interactive option buttons and submits selected answer', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const answers = []
  const msg = {
    id: 'clarification-turn:assistant',
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    meta: {
      paused: true,
      serverTurnId: 'clarification-turn',
      serverLastSequence: 4,
      serverClarification: {
        question: '请选择输出格式？',
        why: 'PPT 与 Word 的结构侧重不同',
        options: ['PPT 演示文稿（推荐）', 'Word 详述文档'],
      },
    },
  }

  try {
    await act(async () => root.render(
      <MessageRow
        msg={msg}
        rowKey={msg.id}
        sessionId="clarification-session"
        generatingMessageId=""
        lang="zh"
        onAnswerClarification={(payload) => answers.push(payload)}
        t={(key) => key}
      />,
    ))
    const card = rootElement.querySelector('[data-testid="clarification-request-card"]')
    assert.ok(card)
    assert.match(card.textContent, /PPT 与 Word 的结构侧重不同/)
    const optionButtons = [...card.querySelectorAll('[data-testid="clarification-option"]')]
    assert.equal(optionButtons.length, 2)
    await act(async () => {
      optionButtons[0].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    assert.equal(answers.length, 1)
    assert.equal(answers[0].sessionId, 'clarification-session')
    assert.equal(answers[0].response, 'PPT 演示文稿（推荐）')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
