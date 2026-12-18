import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readIndexedWindow } from '../server/adapters/indexedTextWindow.js'
import { createScanFlights } from '../server/utils/scanFlights.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'

test('sparse offsets reuse bytes only for the same owner and revision, preserving UTF8 and CRLF', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'window-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'large.txt')
  const lines = Array.from({length: 15000}, (_, i) => i + ' 文本📎' + 'x'.repeat(180))
  writeFileSync(file, lines.join('\r\n'))
  const read = (offset, userId='a') => readIndexedWindow(file, { offset, limit: 40, userId })
  const first = await read(12000)
  const later = await read(12040)
  assert.equal(later.lines.join('\n'), lines.slice(12040, 12080).join('\r\n') + '\r')
  assert.ok(later.bytesRead < first.bytesRead / 10)
  assert.equal((await read(12040, 'b')).startByte, 0)
  writeFileSync(file, 'new\n' + lines.join('\n'))
  const changed = await read(12040)
  assert.equal(changed.startByte, 0)
  assert.equal(changed.lines[0], lines[12039])
  const tail = await read(14999)
  assert.deepEqual(tail.lines, lines.slice(-2))
  assert.equal(tail.hasMore, false)
  await assert.rejects(readIndexedWindow(file, { offset: 0, limit: 1, signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('only simultaneous scans in the same scope coalesce; a cancelled reader cannot cancel the other', async () => {
  let launches = 0
  const scan = createScanFlights(async (args, { signal }) => { launches++; signal.throwIfAborted(); return 'rows' })
  const ctx = { cwd: '/repo', userId: 'user' }
  const controller = new AbortController()
  const aborted = scan(['--files'], { ...ctx, signal: controller.signal })
  const kept = scan(['--files'], ctx)
  controller.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  assert.equal(await kept, 'rows')
  assert.equal(launches, 1)
  await Promise.all([scan(['--files'],ctx), scan(['--files'], { ...ctx, userId:'other' }), scan(['--files'], { ...ctx, cwd:'/elsewhere' })])
  assert.equal(launches, 4)
})

test('repeated symbol lookups recommend small unread windows, never opening arbitrary tool-supplied paths', () => {
  const work = createTaskWork()
  work.observe({ name:'read_file' }, { ok:true, path:'src/app.js', content:'a', offset:40, returnedLines:20 })
  for (let i=0;i<3;i++) work.observe({ name:'find_symbol', args:{ name:'price' } },
    { ok:true, total:4, symbols:[{file:'src/app.js',line:51}, {file:'src/cart.js',line:88}, {file:'../outside.js',line:2}, {file:'/etc/other.js',line:3}] })
  const resumed = createTaskWork({ guards:work.snapshot() })
  assert.deepEqual(resumed.project().next.suggestedReads, [{ path:'src/cart.js',offset:75,limit:25 }])
  assert.equal(resumed.inspection(), null)
  resumed.mutation(['src/cart.js'])
  assert.equal(resumed.project().next, null)
})
