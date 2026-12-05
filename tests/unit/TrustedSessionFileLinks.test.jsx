import assert from 'node:assert/strict'
import test from 'node:test'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import ChatMessages from '../../src/pages/ChatSplit/ChatMessages.jsx'
import { setupDom } from './helpers/messageRowActivityTestUtils.js'

const OWNER_A = '["backend-local","user-alice"]'
const OWNER_B = '["backend-local","user-bob"]'

function renderChat(root, props) {
  return act(async () => root.render(
    <I18nProvider>
      <ChatMessages {...props} />
    </I18nProvider>,
  ))
}

test('ChatMessages resolves cross-turn links across reload and updates on file replacement', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const guidePath = 'D:\\workspace\\docs\\guide.html'
  const opened = []
  const persisted = [
    {
      id: 't1:assistant',
      role: 'assistant',
      content: 'Created initial guide.',
      timestamp: 1,
      meta: {
        serverTurnId: 'turn-1',
        verifiedLocalFiles: [{ id: 'receipt-v1', path: guidePath, filename: 'guide.html', size: 120 }],
      },
    },
    {
      id: 't2:assistant',
      role: 'assistant',
      content: 'Updated the guide in place.',
      timestamp: 2,
      meta: {
        serverTurnId: 'turn-2',
        verifiedLocalFiles: [{ id: 'receipt-v2', path: guidePath, filename: 'guide.html', size: 240 }],
      },
    },
    {
      id: 't3:assistant',
      role: 'assistant',
      content: 'Review `docs/guide.html` for the latest changes.',
      timestamp: 3,
      meta: { serverTurnId: 'turn-3', verifiedLocalFiles: [] },
    },
  ]

  let root = createRoot(rootElement)
  try {
    await renderChat(root, {
      messages: JSON.parse(JSON.stringify(persisted)),
      sessionId: 'session-alpha',
      recoveryOwnerScope: OWNER_A,
      onOpenArtifact: (artifact) => opened.push(artifact),
    })
    const followup = rootElement.querySelector('#message-t3\\:assistant')
    const link = followup?.querySelector('[data-testid="inline-artifact-link"]')
    assert.ok(link, 'cross-turn relative link should resolve after cold reload')
    assert.equal(link.getAttribute('href'), '/api/local-files/verified/receipt-v2?turnId=turn-2')

    await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(opened.length, 1)
    assert.equal(opened[0].directFile.id, 'receipt-v2')

    // Unmount and cold-mount again from serialized storage.
    await act(async () => root.unmount())
    root = createRoot(rootElement)
    await renderChat(root, {
      messages: JSON.parse(JSON.stringify(persisted)),
      sessionId: 'session-alpha',
      recoveryOwnerScope: OWNER_A,
      onOpenArtifact: (artifact) => opened.push(artifact),
    })
    const reloadedLink = rootElement.querySelector('#message-t3\\:assistant [data-testid="inline-artifact-link"]')
    assert.equal(reloadedLink?.getAttribute('href'), '/api/local-files/verified/receipt-v2?turnId=turn-2')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('ChatMessages invalidates deleted and revoked files and fails closed on ambiguous basenames', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const guideA = 'D:\\workspace\\docs\\guide.html'
  const guideB = 'D:\\workspace\\archive\\guide.html'
  const deletedPath = 'D:\\workspace\\tmp\\draft.html'
  const messages = [
    {
      id: 'm1',
      role: 'assistant',
      content: 'Created three files.',
      timestamp: 1,
      meta: {
        serverTurnId: 't1',
        verifiedLocalFiles: [
          { id: 'r-a', path: guideA, filename: 'guide.html' },
          { id: 'r-b', path: guideB, filename: 'guide.html' },
          { id: 'r-del', path: deletedPath, filename: 'draft.html' },
        ],
      },
    },
    {
      id: 'm2',
      role: 'assistant',
      content: 'Removed old draft `tmp/draft.html` and revoked archive root.',
      timestamp: 2,
      meta: {
        serverTurnId: 't2',
        toolCalls: [{
          id: 'del-1',
          name: 'delete_file',
          status: 'done',
          args: { path: deletedPath },
          result: { ok: true, path: deletedPath },
        }],
        revokedRoots: ['D:\\workspace\\archive'],
      },
    },
    {
      id: 'm3',
      role: 'assistant',
      content: 'Check `tmp/draft.html`, `archive/guide.html`, and `docs/guide.html`.',
      timestamp: 3,
      meta: { serverTurnId: 't3', verifiedLocalFiles: [] },
    },
  ]

  try {
    await renderChat(root, {
      messages,
      sessionId: 'session-del',
      recoveryOwnerScope: OWNER_A,
    })
    const m2Links = [...rootElement.querySelectorAll('#message-m2 [data-testid="inline-artifact-link"]')]
    assert.equal(m2Links.length, 0, 'deleting turn must not keep linking the deleted file')

    const m3Links = [...rootElement.querySelectorAll('#message-m3 [data-testid="inline-artifact-link"]')]
    assert.equal(m3Links.length, 1, 'only the non-deleted, non-revoked docs/guide.html may remain clickable')
    assert.equal(m3Links[0].textContent, 'docs/guide.html')
    assert.equal(m3Links[0].getAttribute('href'), '/api/local-files/verified/r-a?turnId=t1')

    // Now render without revoking archive so both guide.html paths are live -> bare `guide.html` is ambiguous.
    await renderChat(root, {
      messages: [
        messages[0],
        {
          id: 'm-ambig',
          role: 'assistant',
          content: 'Bare `guide.html` is ambiguous, while `docs/guide.html` and `archive/guide.html` are unique.',
          timestamp: 4,
          meta: { serverTurnId: 't4', verifiedLocalFiles: [] },
        },
      ],
      sessionId: 'session-ambig',
      recoveryOwnerScope: OWNER_A,
    })
    const ambigLinks = [...rootElement.querySelectorAll('#message-m-ambig [data-testid="inline-artifact-link"]')]
    assert.deepEqual(ambigLinks.map((node) => node.textContent), ['docs/guide.html', 'archive/guide.html'])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('ChatMessages rejects cross-session/cross-owner receipts and fails closed when sessionId is absent', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const messages = [
    {
      id: 'foreign-session-msg',
      role: 'assistant',
      content: 'Foreign session delivery',
      timestamp: 1,
      meta: {
        sessionId: 'session-other',
        serverTurnId: 't-other',
        verifiedLocalFiles: [{ id: 'r-other', path: 'D:\\workspace\\docs\\other.html', filename: 'other.html' }],
      },
    },
    {
      id: 'foreign-owner-msg',
      role: 'assistant',
      content: 'Foreign owner delivery',
      timestamp: 2,
      meta: {
        ownerScope: OWNER_B,
        serverTurnId: 't-bob',
        verifiedLocalFiles: [{ id: 'r-bob', path: 'D:\\workspace\\docs\\bob.html', filename: 'bob.html' }],
      },
    },
    {
      id: 'followup-msg',
      role: 'assistant',
      content: 'Mentioning `docs/other.html` and `docs/bob.html`.',
      timestamp: 3,
      meta: { serverTurnId: 't-follow', verifiedLocalFiles: [] },
    },
  ]

  try {
    await renderChat(root, {
      messages,
      sessionId: 'session-alpha',
      recoveryOwnerScope: OWNER_A,
    })
    assert.equal(rootElement.querySelectorAll('#message-followup-msg [data-testid="inline-artifact-link"]').length, 0)

    // Explicit ownerScope without sessionId must fail closed even for matching receipts.
    await renderChat(root, {
      messages: [
        {
          id: 'own-msg',
          role: 'assistant',
          content: 'Own delivery',
          timestamp: 1,
          meta: {
            serverTurnId: 't-own',
            verifiedLocalFiles: [{ id: 'r-own', path: 'D:\\workspace\\docs\\own.html', filename: 'own.html' }],
          },
        },
        {
          id: 'own-follow',
          role: 'assistant',
          content: 'Check `docs/own.html`.',
          timestamp: 2,
          meta: { serverTurnId: 't-own-2', verifiedLocalFiles: [] },
        },
      ],
      sessionId: '',
      recoveryOwnerScope: OWNER_A,
    })
    assert.equal(rootElement.querySelectorAll('#message-own-follow [data-testid="inline-artifact-link"]').length, 0)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
