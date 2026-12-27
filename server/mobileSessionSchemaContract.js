/** The nullable column cannot infer ownership of tokens minted before v125. */
export function collectMobileSessionSchemaProblems(db) {
  const missing = []
  const column = db.prepare("SELECT name, type, \"notnull\" AS required, pk, dflt_value FROM pragma_table_info('sessions')")
    .all().find(row => row.name === 'mobile_access_key_id')
  if (!column) missing.push('column:sessions.mobile_access_key_id')
  else if (String(column.type).toUpperCase() !== 'TEXT' || column.required || column.pk || column.dflt_value != null) {
    missing.push('column-shape:sessions.mobile_access_key_id')
  }
  const linked = db.prepare("SELECT * FROM pragma_foreign_key_list('sessions')").all().some(row =>
    row.from === 'mobile_access_key_id' && row.table === 'mobile_access_keys'
    && row.to === 'id' && row.on_delete === 'CASCADE')
  if (!linked) missing.push('foreign-key:sessions.mobile_access_key_id')
  const index = db.prepare("SELECT name, \"unique\" AS isUnique, partial FROM pragma_index_list('sessions')")
    .all().find(row => row.name === 'idx_sessions_mobile_key_user')
  const columns = db.prepare("SELECT name FROM pragma_index_info('idx_sessions_mobile_key_user') ORDER BY seqno")
    .all().map(row => row.name)
  if (!index || index.isUnique || index.partial || columns.join(',') !== 'mobile_access_key_id,user_id') {
    missing.push('index-shape:idx_sessions_mobile_key_user')
  }
  const keyColumns = db.prepare("SELECT name, pk FROM pragma_table_info('mobile_access_keys')").all()
  if (!keyColumns.some(row => row.name === 'id' && row.pk === 1)
    || ['user_id', 'expires_at', 'revoked_at'].some(name => !keyColumns.some(row => row.name === name))) {
    missing.push('table-shape:mobile_access_keys')
  }
  return missing
}
