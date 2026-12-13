import { databaseSchemaIncompleteError } from '../dbSchemaContract.js'

/** A NULL binding means unknown historical workspace, not the current default. */
export function migrateToV123(db) {
  const columns = db.prepare('SELECT name, type, "notnull" AS not_null, pk, dflt_value FROM pragma_table_info(?)')
    .all('jobs')
  const binding = columns.find(({ name }) => name === 'workspace_binding_json')
  if (columns.length && !binding) {
    db.exec('ALTER TABLE jobs ADD COLUMN workspace_binding_json TEXT')
    return
  }
  if (!binding || String(binding.type).toUpperCase() !== 'TEXT' || binding.not_null || binding.pk || binding.dflt_value != null) {
    throw databaseSchemaIncompleteError({
      expectedVersion: 123,
      stage: 'migration-v123',
      missing: [columns.length ? 'column-shape:jobs.workspace_binding_json' : 'table:jobs'],
    })
  }
}
