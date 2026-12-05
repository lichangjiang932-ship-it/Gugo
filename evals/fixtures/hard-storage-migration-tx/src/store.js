import { appendWalRecord, readWalRecords } from './wal.js'
import { listByPrefix } from './query.js'
import { runMigrations } from './migrations.js'
import { createTransactionRunner } from './transaction.js'

export function openStore(walPath) {
  const data = new Map()
  const appliedMigrations = new Set()

  for (const record of readWalRecords(walPath)) {
    if (record.op === 'set') data.set(record.key, record.value)
    else if (record.op === 'delete') data.delete(record.key)
    else if (record.op === 'migration') appliedMigrations.add(record.id)
  }

  const store = {
    get(key) {
      return data.has(key) ? structuredClone(data.get(key)) : undefined
    },
    set(key, value) {
      const cloned = structuredClone(value)
      data.set(key, cloned)
      appendWalRecord(walPath, { op: 'set', key, value: cloned })
    },
    delete(key) {
      data.delete(key)
      appendWalRecord(walPath, { op: 'delete', key })
    },
    list(prefix = '') {
      return listByPrefix(data, prefix).map((item) => ({ key: item.key, value: structuredClone(item.value) }))
    },
    appliedMigrations() {
      return [...appliedMigrations]
    },
    migrate(migrations) {
      return runMigrations(store, migrations)
    },
    transaction(fn) {
      return txRunner(fn)
    },
  }

  const txRunner = createTransactionRunner(store)
  return store
}
