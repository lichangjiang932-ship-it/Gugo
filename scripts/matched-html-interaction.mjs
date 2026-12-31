import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

const sessionId = 'matched-order-session'
const turnId = 'matched-order-turn'
const artifactId = 'matched-order-report'
const filename = 'orders.html'
const source = new URL('../evals/fixtures/matched-orders.html', import.meta.url)

export async function seedOrderPreview(userId) {
  const { importLegacySessions } = await import('../server/services/legacySessionImportService.js')
  const { appendTurnArtifact } = await import('../server/services/turnArtifactStore.js')
  const now = Date.now()
  await fs.mkdir(process.env.ARTIFACT_DIR, { recursive: true })
  await fs.copyFile(source, path.join(process.env.ARTIFACT_DIR, filename))
  importLegacySessions({ userId, sessions: [{
    id: sessionId, title: 'Order selection', createdAt: now,
    messages: [
      { id: turnId + ':user', role: 'user', content: 'Prepare the local order selection.', createdAt: now },
      { id: turnId + ':assistant', role: 'assistant', content: 'Order selection ready.', createdAt: now + 1,
        modelContext: { version: 1, turnId, turnCompletedAt: now + 1,
          artifactIds: [artifactId], deliveryArtifactIds: [artifactId] } },
    ],
  }] })
  appendTurnArtifact({ id: artifactId, userId, sessionId, turnId, type: 'html', title: filename,
    filename, url: '/api/artifacts/' + filename })
}

export async function checkOrderPreview(page) {
  await page.locator('[data-session-row="' + sessionId + '"] [data-session-open]').click()
  const card = page.locator('[data-testid="artifact-open-card"][title="' + filename + '"]')
  await card.click()
  const frame = page.locator('iframe[title="' + filename + '"]')
  await frame.waitFor({ state: 'visible' })
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts')
  const preview = frame.contentFrame()
  const orders = preview.locator('#orders label')
  await orders.first().waitFor({ state: 'visible' })
  assert.equal(await orders.count(), 6)
  await preview.getByLabel('Status').selectOption('Paid')
  assert.equal(await orders.count(), 5)
  await preview.getByLabel('From').fill('2026-02-03')
  await preview.getByLabel('Through').fill('2026-02-05')
  const filtered = ['A3 Paid 2026-02-03 1050', 'A4 Paid 2026-02-04 0', 'A5 Paid 2026-02-05 -75']
  assert.deepEqual(await orders.allTextContents(), filtered)
  const boxes = preview.getByRole('checkbox')
  await boxes.first().focus()
  for (const key of ['Space', 'Tab', 'Tab', 'Space', 'Tab', 'Enter']) await page.keyboard.press(key)
  const csv = 'id,status,date,cents\nA3,Paid,2026-02-03,1050\nA5,Paid,2026-02-05,-75'
  const exported = preview.locator('#csv')
  await exported.waitFor({ state: 'visible' })
  assert.equal(await exported.innerText(), csv)

  // Reload the sandboxed document itself. Filter state travels in its fragment.
  const documentFrame = await (await frame.elementHandle()).contentFrame()
  await Promise.all([
    page.waitForEvent('framenavigated', { predicate: target => target === documentFrame, timeout: 15000 }),
    documentFrame.evaluate(() => location.reload()),
  ])
  await orders.first().waitFor({ state: 'visible' })
  assert.equal(await preview.getByLabel('Status').inputValue(), 'Paid')
  assert.equal(await preview.getByLabel('From').inputValue(), '2026-02-03')
  assert.equal(await preview.getByLabel('Through').inputValue(), '2026-02-05')
  assert.deepEqual(await orders.allTextContents(), filtered)
  assert.equal(await exported.textContent(), '')
  return { filtered, csv, restored: true }
}
