import assert from 'node:assert/strict'
import test from 'node:test'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import { registerUiContributions } from '../../src/plugins/uiContributionRegistry.js'
import ChatMessages from '../../src/pages/ChatSplit/ChatMessages.jsx'
import { setupDom } from './helpers/messageRowActivityTestUtils.js'

const owner = '["backend-local","user-alice"]'

test('draft, send and token updates skip unchanged Markdown rows and use the latest committed handlers', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const commits = []
  const actions = []
  const dispose = registerUiContributions('row-perf', [{
    id: 'count', slot: 'conversation-node',
    component: function CountRow({ msg }) {
      commits.push(msg.id)
      return null
    },
  }])
  const first = {
    id: 'old', role: 'assistant', content: 'A finished answer.', timestamp: 1,
    meta: { serverTurnId: 'turn-one', verifiedLocalFiles: [{ id: 'receipt-1', path: 'D:/docs/guide.html', filename: 'guide.html', size: 12 }] },
  }
  const second = { id: 'history', role: 'assistant', content: 'Review `docs/guide.html`.', timestamp: 2, meta: { serverTurnId: 'turn-two' } }
  const third = { id: 'send', role: 'user', content: 'Continue', timestamp: 3 }
  const history = [first, second]
  const live = (text) => ({ id: 'stream', role: 'assistant', content: text, timestamp: 4, meta: { streaming: true } })
  const render = (messages, revision, isGenerating = false, extra = {}) => act(async () => root.render(
    <I18nProvider>
      <ChatMessages
        messages={messages} sessionId="s" recoveryOwnerScope={owner} isGenerating={isGenerating}
        onOpenArtifact={(artifact) => actions.push([revision, artifact.directFile.id])}
        onForkMessage={(msg) => actions.push([revision, msg.id])}
        onSideEffectResolved={() => {}} onOpenInPreview={() => {}} onManageModels={() => {}}
        onAuthorizeDirectoryRequest={() => {}} onRejectDirectoryRequest={() => {}}
        onExpandCompaction={() => {}} onAnswerClarification={() => {}} onRetryModelFailure={() => {}}
        {...extra}
      />
    </I18nProvider>,
  ))
  const get = id => document.querySelector(`[data-testid="${id}"]`)
  try {
    await render(history, 1)
    assert.ok(commits.includes('history'))
    commits.length = 0
    await render(history, 2)
    assert.deepEqual(commits, [], 'a new set of parent callbacks is not new message content')
    await act(async () => get('fork-assistant-message').click())
    assert.deepEqual(actions, [[2, 'old']])
    await render([...history, third, live('Start')], 3, true)
    assert.deepEqual(commits, ['stream'], 'a newly accepted send does not redraw completed assistant rows')
    assert.equal(get('fork-assistant-message'), null)
    assert.ok(get('assistant-message-actions'), 'completed messages stay copyable during a running turn')
    assert.match(document.getElementById('message-send').textContent, /Continue/)
    commits.length = 0
    await render([...history, third, live('Next token')], 4, true)
    assert.deepEqual(commits, ['stream'])
    assert.match(document.getElementById('message-stream').textContent, /Next token/)
    const link = document.querySelector('#message-history [data-testid="inline-artifact-link"]')
    assert.ok(link)
    await act(async () => link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.deepEqual(actions.at(-1), [4, 'receipt-1'])
    const changed = { ...first, meta: { ...first.meta, verifiedLocalFiles: [{ ...first.meta.verifiedLocalFiles[0], id: 'receipt-2' }] } }
    await render([changed, second, third, live('Another')], 5, true)
    assert.match(document.querySelector('#message-history [data-testid="inline-artifact-link"]').getAttribute('href'), /receipt-2/)
    await render(history, 6, false, { onForkMessage: undefined })
    assert.equal(get('fork-assistant-message'), null)
    await render(history, 7)
    await act(async () => get('fork-assistant-message').click())
    assert.deepEqual(actions.at(-1), [7, 'old'])
  } finally {
    await act(async () => root.unmount())
    dispose()
    dom.window.close()
  }
})

test('row memoization cannot retain a removed retry handler or call a stale one', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const messages = [{
    id: 'failed', role: 'assistant', content: 'Configure a model before sending.', timestamp: 1,
    meta: { failed: true, serverFailure: { code: 'MODEL_CONFIG_MISSING' } },
  }]
  const retried = []
  const render = handler => act(async () => root.render(
    <I18nProvider>
      <ChatMessages messages={messages} sessionId="s" onRetryModelFailure={handler} />
    </I18nProvider>,
  ))
  const button = () => document.querySelector('[data-testid="retry-model-request"]')
  try {
    await render(() => assert.fail('stale handler'))
    await render(msg => retried.push(msg.id))
    await act(async () => button().click())
    assert.deepEqual(retried, ['failed'])
    await render(undefined)
    assert.equal(button(), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
