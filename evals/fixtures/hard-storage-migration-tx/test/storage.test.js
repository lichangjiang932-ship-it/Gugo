import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openStore } from '../src/index.js'

function tempWal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-eval-'))
  return { dir, walPath: path.join(dir, 'store.wal') }
}

test('migrations are idempotent across reopens and roll back on failure', () => {
  const { dir, walPath } = tempWal()
  const store = openStore(walPath)
  const calls = []
  const migrations = [
    { id: '001_seed', up: (s) => { calls.push('001'); s.set('version', 1) } },
    { id: '002_users', up: (s) => { calls.push('002'); s.set('user:1', { name: 'Ada' }) } },
  ]
  store.migrate(migrations)
  store.migrate(migrations)
  assert.deepEqual(calls, ['001', '002'])
  assert.deepEqual(store.appliedMigrations(), ['001_seed', '002_users'])

  const reopened = openStore(walPath)
  reopened.migrate(migrations)
  assert.deepEqual(calls, ['001', '002'])

  assert.throws(() => reopened.migrate([
    ...migrations,
    {
      id: '003_broken',
      up: (s) => {
        s.set('partial', 'should-not-persist')
        throw new Error('migration boom')
      },
    },
  ]), /migration boom/)
  assert.equal(reopened.get('partial'), undefined)
  assert.equal(openStore(walPath).get('partial'), undefined)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('transactions roll back on rejection and serialize concurrent updates', async () => {
  const { dir, walPath } = tempWal()
  const store = openStore(walPath)
  store.set('counter', 0)

  await assert.rejects(() => store.transaction(async (tx) => {
    tx.set('counter', 999)
    tx.set('ghost', true)
    throw new Error('tx abort')
  }), /tx abort/)
  assert.equal(store.get('counter'), 0)
  assert.equal(store.get('ghost'), undefined)
  assert.equal(openStore(walPath).get('counter'), 0)

  await Promise.all(Array.from({ length: 20 }, () => store.transaction(async (tx) => {
    const current = tx.get('counter')
    await new Promise((resolve) => setTimeout(resolve, 2))
    tx.set('counter', current + 1)
  })))
  assert.equal(store.get('counter'), 20)
  assert.equal(openStore(walPath).get('counter'), 20)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('recovers cleanly from a truncated trailing WAL record', () => {
  const { dir, walPath } = tempWal()
  const store = openStore(walPath)
  store.set('k1', 'good')
  fs.appendFileSync(walPath, '{"op":"set","key":"k2","val', 'utf8')

  const recovered = openStore(walPath)
  assert.equal(recovered.get('k1'), 'good')
  assert.equal(recovered.get('k2'), undefined)
  recovered.set('k3', 'after-crash')
  assert.equal(openStore(walPath).get('k3'), 'after-crash')
  fs.rmSync(dir, { recursive: true, force: true })
})
