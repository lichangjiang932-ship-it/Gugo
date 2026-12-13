import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { readSourceTree } from './sourceTree.js'

test('chat split keeps task details out of the main chat surface', () => {
  const source = readSourceTree('../src/pages/ChatSplit/')

  assert.doesNotMatch(source, /const tasks = state\.tasks/)
  assert.doesNotMatch(source, /hasTasks=\{tasks\.length > 0\}/)
  assert.doesNotMatch(source, /import ChatTaskStrip from '\.\/ChatTaskStrip'/)
  assert.doesNotMatch(source, /<ChatTaskStrip/)
  assert.doesNotMatch(source, /<ChatTaskPanel/)
})

test('chat keeps a real pause action without exposing the task strip', () => {
  const chatSource = readSourceTree('../src/pages/ChatSplit/')
  const chatEntrySource = fs.readFileSync(new URL('../src/pages/ChatSplit/index.jsx', import.meta.url), 'utf8')
  const recoverySource = fs.readFileSync(new URL('../src/pages/ChatSplit/useChatTurnRecovery.js', import.meta.url), 'utf8')
  const viewSource = fs.readFileSync(new URL('../src/pages/ChatSplit/ChatSplitView.jsx', import.meta.url), 'utf8')
  const detailSource = fs.readFileSync(new URL('../src/pages/TaskRunPanel.jsx', import.meta.url), 'utf8')

  assert.match(recoverySource, /pauseServerTurn\(/)
  assert.match(chatEntrySource, /onPause=\{handlePause\}/)
  assert.match(viewSource, /onPause=\{onPause\}/)
  assert.doesNotMatch(chatEntrySource, /onAbort=\{handleAbort\}/)
  assert.doesNotMatch(chatSource, /onAbortTask=\{handleAbortTask\}/)
  assert.doesNotMatch(chatSource, /status:\s*'paused'/)
  assert.doesNotMatch(chatSource, /status:\s*'stopped'/)

  assert.doesNotMatch(detailSource, /status === 'paused'/)
  assert.doesNotMatch(detailSource, /handlePause/)
  assert.doesNotMatch(detailSource, /handleInterrupt/)
})

test('chat task views avoid speculative numeric progress while a model request is running', () => {
  const chatSource = readSourceTree('../src/pages/ChatSplit/')
  const serverTurnSource = fs.readFileSync(new URL('../src/pages/ChatSplit/serverTurnFlow.js', import.meta.url), 'utf8')
  const detailSource = fs.readFileSync(new URL('../src/pages/TaskRunPanel.jsx', import.meta.url), 'utf8')

  assert.doesNotMatch(chatSource, /progress:\s*10/)
  assert.doesNotMatch(chatSource, /chunkCount/)
  assert.doesNotMatch(chatSource, /nextProgress/)
  assert.match(serverTurnSource, /let currentAssistantText = ''/)
  assert.match(serverTurnSource, /currentAssistantText = String\(event\.payload\?\.assistantText \|\| ''\)/)
  assert.match(serverTurnSource, /currentAssistantText \+= String\(event\.payload\.text\)/)
  assert.match(serverTurnSource, /const appendMissingAssistantText = \(candidate\) => \{/)
  assert.match(serverTurnSource, /const suffix = missingAssistantTextSuffix\(currentAssistantText, candidate\)/)
  assert.match(serverTurnSource, /if \(suffix\) dispatchMessage\('APPEND_TO_LAST_MESSAGE', suffix\)/)
  assert.match(serverTurnSource, /currentAssistantText = mergeAssistantText\(currentAssistantText, candidate\)/)
  assert.match(serverTurnSource, /appendMissingAssistantText\(terminal\.payload\?\.text\)/)
  assert.match(serverTurnSource, /stepLabel:\s*t\('chat\.serverTurn\.submit'\)/)

  assert.doesNotMatch(detailSource, /task\.progress/)
  assert.doesNotMatch(detailSource, /strokeDashoffset/)
})

test('chat forwards the persisted tool switches to the server turn flow', () => {
  const chatSource = readSourceTree('../src/pages/ChatSplit/')
  const serverTurnSource = fs.readFileSync(new URL('../src/pages/ChatSplit/serverTurnFlow.js', import.meta.url), 'utf8')

  assert.match(chatSource, /toolsConfig:\s*state\.toolsConfig/)
  assert.match(serverTurnSource, /toolsConfig:\s*buildServerToolsConfig\(toolsConfig,\s*localPathAccess,\s*historyMessages\)/)
})
