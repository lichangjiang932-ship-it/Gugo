import { databaseSchemaIncompleteError } from '../dbSchemaContract.js'

// Existing revisions keep their original, independent step semantics.
// The registry commits both additions and the version in one transaction.
export function migrateToV124(db) {
  const columns = db.prepare("SELECT name, type, \"notnull\" AS required, dflt_value FROM pragma_table_info('goal_plan_steps')").all()
  const invalid = missing => databaseSchemaIncompleteError({ expectedVersion: 124, stage: 'migration-v124', missing })
  if (!columns.length) throw invalid(['table:goal_plan_steps'])
  for (const [name, fallback] of [['depends_on_json', "'[]'"], ['blocked_reason', "''"]]) {
    const column = columns.find(item => item.name === name)
    if (!column) {
      db.exec(`ALTER TABLE goal_plan_steps ADD COLUMN ${name} TEXT NOT NULL DEFAULT ${fallback}`)
    } else if (String(column.type).toUpperCase() !== 'TEXT' || !column.required || column.dflt_value !== fallback) {
      throw invalid([`column-shape:goal_plan_steps.${name}`])
    }
  }
}
