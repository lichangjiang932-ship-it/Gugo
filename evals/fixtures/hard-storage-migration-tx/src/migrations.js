export function runMigrations(store, migrations = []) {
  const applied = []
  for (const migration of migrations) {
    // BUG 1: does not check if migration.id was already applied
    // BUG 2: does not roll back partial writes if migration.up throws
    migration.up(store)
    applied.push(migration.id)
  }
  return applied
}
