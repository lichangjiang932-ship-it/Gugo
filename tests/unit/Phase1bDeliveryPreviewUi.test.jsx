import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import MessageRow from '../../src/pages/ChatSplit/chatMessages/MessageRow.jsx'
import { buildVerifiedLocalFileReferences } from '../../src/lib/localFileReferences.js'
import { artifactHtmlPreviewCsp } from '../../server/services/artifactHtmlPreviewService.js'

function mountDom(context) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const root = createRoot(document.getElementById('root'))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  return root
}

test('verified local HTML receipt tied to a managed HTML artifact keeps managedPreviewUrl for interactive scripts', () => {
  const refs = buildVerifiedLocalFileReferences({
    verifiedLocalFiles: [{
      id: 'local-html-1',
      path: 'D:\\out\\chart.html',
      filename: 'chart.html',
      size: 2048,
      relatedArtifactIds: ['art-html-1'],
    }],
    serverArtifacts: [{
      id: 'art-html-1',
      filename: 'chart.html',
      type: 'html',
      url: '/api/artifacts/art-html-1',
    }],
    deliveryArtifactIds: ['art-html-1'],
    messageId: 'm1',
    turnId: 't1',
  })
  assert.equal(refs.length, 1)
  assert.equal(refs[0].managedPreviewUrl, '/api/artifacts/art-html-1')
  assert.equal(refs[0].previewArtifact.directFile.managedPreviewUrl, '/api/artifacts/art-html-1')
  assert.match(refs[0].url, /^\/api\/local-files\/verified\/local-html-1/)
})

test('artifactHtmlPreviewCsp includes ticket-scoped assetSource in img-src and media-src', () => {
  const source = 'http://127.0.0.1:5175/api/artifacts/previews/ticket123/assets/'
  const csp = artifactHtmlPreviewCsp({}, { assetSource: source })
  const img = csp.split('; ').find((d) => d.startsWith('img-src ')) || ''
  const media = csp.split('; ').find((d) => d.startsWith('media-src ')) || ''
  assert.ok(img.includes(source), 'img-src must permit ticketed assets from opaque sandbox origin')
  assert.ok(media.includes(source), 'media-src must permit ticketed media from opaque sandbox origin')
})

test('MessageRow preserves visibleAnswer and renders IncompleteTaskNotice for structured verification failure and non-file failures', async (context) => {
  const root = mountDom(context)
  const msg = {
    id: 't-fail:assistant',
    role: 'assistant',
    content: '我已完成部分修改，但单元测试仍报错。',
    meta: {
      failed: true,
      serverTurnId: 't-fail',
      serverFailure: {
        code: 'TURN_INCOMPLETE',
        incompleteReason: 'task_verification_repair_exhausted',
        missingRequirements: ['project_check_pass'],
        taskVerification: {
          failures: 3,
          maxFailures: 3,
          checks: [{ command: 'npm test', exitCode: 1, summary: '1 test failed' }],
        },
      },
      verifiedLocalFiles: [{ id: 'f1', path: 'D:/repo/a.js', filename: 'a.js', size: 100 }],
    },
  }
  await act(async () => root.render(
    <MessageRow msg={msg} rowKey={msg.id} generatingMessageId="" lang="zh" t={(k) => k} />,
  ))
  assert.match(document.body.textContent, /我已完成部分修改，但单元测试仍报错。/)
  assert.ok(document.querySelector('[data-testid="incomplete-task-notice"]'))
  assert.equal(document.body.textContent.includes('chatMessages.replyPartiallyCompleted'), false)
})

test('MessageRow does not show IncompleteTaskNotice on a hand-paused user_paused turn', async (context) => {
  const root = mountDom(context)
  const msg = {
    id: 't-pause:assistant',
    role: 'assistant',
    content: '已暂停。',
    meta: {
      paused: true,
      failed: false,
      streaming: false,
      serverConnectionState: 'paused',
      serverTurnId: 't-pause',
      serverClarification: { reason_code: 'user_paused' },
      verifiedLocalFiles: [{ id: 'f1', path: 'D:/repo/a.js', filename: 'a.js', size: 100 }],
    },
  }
  await act(async () => root.render(
    <MessageRow msg={msg} rowKey={msg.id} generatingMessageId="" lang="zh" t={(k) => k} />,
  ))
  assert.equal(document.querySelector('[data-testid="incomplete-task-notice"]'), null)
})
