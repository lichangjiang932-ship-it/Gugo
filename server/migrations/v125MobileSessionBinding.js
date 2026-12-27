import { databaseSchemaIncompleteError } from '../dbSchemaErrors.js'
import { collectMobileSessionSchemaProblems } from '../mobileSessionSchemaContract.js'

export function migrateToV125(db) {
  const columns = db.prepare("SELECT name FROM pragma_table_info('sessions')").all()
  if (!columns.length) throw databaseSchemaIncompleteError({ expectedVersion: 125, stage: 'migration-v125', missing: ['table:sessions'] })
  if (!columns.some(column => column.name === 'mobile_access_key_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN mobile_access_key_id TEXT REFERENCES mobile_access_keys(id) ON DELETE CASCADE')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_mobile_key_user ON sessions(mobile_access_key_id, user_id)')
  const missing = collectMobileSessionSchemaProblems(db)
  if (missing.length) throw databaseSchemaIncompleteError({ expectedVersion: 125, stage: 'migration-v125', missing })
}
