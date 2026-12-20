import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-attachment-budget-'))
process.env.APP_DATA_DIR = tempDir

const { createManagedAttachment, bindManagedAttachmentsToMessage } = await import('../server/services/managedAttachmentStore.js')
const { prepareManagedAttachmentsForModel } = await import('../server/services/managedAttachmentContent.js')
const { upsertSession, upsertMessage } = await import('../server/services/sessionStore.js')
const { textTokens } = await import('../shared/textTokenEstimate.js')
const { closeDb } = await import('../server/db.js')
const { issueTestSession } = await import('./helpers/testAuth.js')

const sessionId = 'chinese-budget-session'
// A real user row: sessions and attachments are owned, and the foreign keys say so.
const { userId } = issueTestSession({ email: 'chinese-budget@example.com' })
upsertSession({ id: sessionId, userId, title: '中文附件预算' })

// 4000 Han characters: about 2400 tokens by the shared rule, and 4000 by the
// one-token-per-character rule this path used to spend its budget with.
const document = '表一的信息需要填入表二中。'.repeat(200)

const attachment = await createManagedAttachment({
  userId,
  sessionId,
  name: '表一.txt',
  mimeType: 'text/plain',
  source: (async function* write() { yield Buffer.from(document, 'utf8') })(),
})

test('a Chinese attachment is budgeted in the same units the threshold is measured in', async () => {
  const budget = 1000
  const prepared = await prepareManagedAttachmentsForModel({
    userId,
    sessionId,
    attachmentIds: [attachment.id],
    text: '把表一的信息填入表二',
    maxAttachmentTokens: budget,
  })

  const inlined = prepared.content.map((part) => String(part.text || '')).join('\n')
  assert.match(inlined, /表一/, 'the document body reached the model')
  // Spent and measured with one rule: a batch that overran the budget here would
  // push the turn past the window the budget came from.
  assert.ok(textTokens(inlined) <= budget, `${textTokens(inlined)} > ${budget}`)
  // And Chinese is charged at a tokenizer's real rate: a 1000-token budget has to
  // carry more than 1000 characters. Under the old rule this was impossible, which
  // is what left a Chinese document truncated while the window had room to spare.
  assert.ok(inlined.length > budget, `inlined only ${inlined.length} characters for ${budget} tokens`)
})

test('nothing is inlined when the budget is spent', async () => {
  const prepared = await prepareManagedAttachmentsForModel({
    userId,
    sessionId,
    attachmentIds: [attachment.id],
    text: '把表一的信息填入表二',
    maxAttachmentTokens: 0,
  })
  const inlined = prepared.content.map((part) => String(part.text || '')).join('\n')
  assert.doesNotMatch(inlined, /表一的信息需要填入表二/)
})

const { createSqliteFileManagedAttachmentRuntimeAdapter } = await import('../server/adapters/sqliteFileManagedAttachmentRuntimeAdapter.js')
const { prepareManagedAttachmentRuntimePort } = await import('../server/core/managedAttachmentRuntimePort.js')
const { materializeManagedAttachmentMessages, selectAttachmentIdsForModelRequest } = await import('../server/services/turnMessageContext.js')
const runtime = prepareManagedAttachmentRuntimePort(createSqliteFileManagedAttachmentRuntimeAdapter())

test('explicit recall selects the last four attachments without limiting new uploads', () => {
  const ids = Array.from({ length: 6 }, (_, index) => 'attachment-' + index)
  const history = [{ role: 'user', managedAttachments: ids.map(id => ({ id })) }]
  assert.deepEqual(selectAttachmentIdsForModelRequest(history, { prompt: 'continue' }), [])
  assert.deepEqual(selectAttachmentIdsForModelRequest(history, { prompt: 'same image' }), ids.slice(-4))
  assert.deepEqual(selectAttachmentIdsForModelRequest(history, { currentAttachmentIds: ids }), ids)
})

async function prepareImage(bytes, maxAttachmentTokens) {
  const receipt = await createManagedAttachment({
    userId, sessionId, name: 'screen.png', mimeType: 'image/png',
    source: (async function* () { yield bytes })(),
  })
  const messageId = 'message-' + receipt.id
  upsertMessage({ id: messageId, userId, sessionId, role: 'user', content: 'inspect' })
  const bound = bindManagedAttachmentsToMessage({ userId, sessionId, messageId, attachmentIds: [receipt.id] })
  const history = [{ role: 'user', content: 'inspect', managedAttachments: bound }]
  const [wire] = await materializeManagedAttachmentMessages(history, {
    userId, sessionId, inlineAttachmentIds: [receipt.id],
    prepareAttachments: request => runtime.prepareAttachments({ ...request, maxAttachmentTokens }),
  })
  assert.equal(history[0].content, 'inspect')
  assert.ok(wire.content.some(part => part.text?.includes(receipt.uri)))
  return wire.content.find(part => part.type === 'image_url')?.image_url.url
}

test('8 MiB passes the receipt hash check while an extra byte or insufficient budget keeps a reference', async () => {
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 1, 42)
  bytes[48 * 1024] = 19
  const image = bytes.subarray(0, -1)
  const url = await prepareImage(image, 3_000_000)
  assert.ok(url?.startsWith('data:image/png;base64,'))
  assert.equal(url.length, 'data:image/png;base64,'.length + Math.ceil(image.length / 3) * 4)
  assert.equal(await prepareImage(bytes, 3_000_000), undefined)
  assert.equal(await prepareImage(bytes.subarray(0, 1024), 10), undefined)
})

test.after(() => closeDb())
