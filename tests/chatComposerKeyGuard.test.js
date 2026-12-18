import assert from 'node:assert/strict'
import test from 'node:test'

import {
  composerKeyIsComposing,
  initialComposerComposition,
  isChatCompositionEvent,
  releaseComposerKey,
  shouldSubmitChatKey,
} from '../src/pages/ChatSplit/chatComposerKeyGuard.js'

test('chat composer submits only an unmodified Enter outside IME composition', () => {
  assert.equal(shouldSubmitChatKey({ key: 'Enter' }), true)
  assert.equal(shouldSubmitChatKey({ key: 'Enter', shiftKey: true }), false)
  assert.equal(shouldSubmitChatKey({ key: 'a' }), false)
})

test('chat composer never submits or navigates history while an IME composition is active', () => {
  const events = [
    { key: 'Enter', isComposing: true },
    { key: 'Enter', nativeEvent: { isComposing: true } },
    { key: 'Enter', keyCode: 229 },
    { key: 'ArrowUp', nativeEvent: { keyCode: 229 } },
  ]

  for (const event of events) {
    assert.equal(isChatCompositionEvent(event), true)
    assert.equal(shouldSubmitChatKey(event), false)
  }
})

test('a later Windows Enter can use 229 only after a real composition and prior Enter release', () => {
  const key = { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: false }
  const composition = initialComposerComposition()
  assert.equal(composerKeyIsComposing(key, composition), true, 'bare 229 has no safe history')
  composition.active = true
  assert.equal(composerKeyIsComposing(key, composition), true, 'candidate confirmation is not Send')
  composition.active = false
  composition.ended = true
  assert.equal(composerKeyIsComposing({ key: 'Enter', code: 'Enter', keyCode: 13 }, composition), true,
    'compositionend by itself does not permit the already-held key')
  releaseComposerKey({ key: 'Process', code: 'Enter' }, composition)
  assert.equal(composerKeyIsComposing(key, composition), false, 'a separate physical Enter may send')
  assert.equal(composerKeyIsComposing({ ...key, nativeEvent: { isComposing: true } }, composition), true,
    'an explicitly composing event still wins over release history')
})

test('composition can end after Enter release, while zero-valued React fields cannot mask native 229', () => {
  const key = { key: 'Enter', code: 'NumpadEnter', keyCode: 0, which: 0, nativeEvent: { keyCode: 229 } }
  const composition = initialComposerComposition()
  composition.active = true
  assert.equal(composerKeyIsComposing(key, composition), true)
  releaseComposerKey(key, composition)
  assert.equal(composerKeyIsComposing(key, composition), true, 'release without compositionend is not enough')
  releaseComposerKey(key, composition)
  composition.active = false
  composition.ended = true
  assert.equal(composerKeyIsComposing(key, composition), false)
  assert.equal(composerKeyIsComposing({ ...key, repeat: true }, composition), true)
  const noCandidate = { ...initialComposerComposition(), ended: true }
  assert.equal(composerKeyIsComposing(key, noCandidate), true, 'a previously unobserved candidate key is fail-closed')
})
