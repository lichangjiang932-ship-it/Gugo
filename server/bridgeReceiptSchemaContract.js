const TABLE = 'bridge_message_receipts'
const REQUIRED = 'id,user_id,integration_id,provider,chat_id,external_user_id,event_id,binding_hash,provider_message_id,is_group,parking_id,channel_id,message_id,state,reason,created_at,updated_at'.split(',')

export function collectBridgeReceiptSchemaProblems(db) {
  const missing = []
  const columns = db.prepare('SELECT name, pk, "notnull" AS required FROM pragma_table_info(?)').all(TABLE)
  for (const name of REQUIRED) if (!columns.some(row => row.name === name)) missing.push(`column:${TABLE}.${name}`)
  if (!columns.some(row => row.name === 'id' && row.pk === 1)) missing.push(`primary-key:${TABLE}`)
  const indexes = db.prepare('SELECT name, "unique" AS isUnique, partial FROM pragma_index_list(?)').all(TABLE)
  const shape = index => db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name).map(row => row.name).join(',')
  if (!indexes.some(index => index.isUnique && !index.partial && shape(index) === 'user_id,integration_id,provider,chat_id,event_id')) {
    missing.push(`unique-key:${TABLE}.event`)
  }
  for (const [name, fields] of [
    ['idx_bridge_receipts_pending', 'user_id,integration_id,provider,state,created_at'],
    ['idx_bridge_receipts_parking', 'user_id,parking_id'],
  ]) {
    if (!indexes.some(index => index.name === name && !index.isUnique && !index.partial && shape(index) === fields)) {
      missing.push(`index-shape:${name}`)
    }
  }
  const keys = db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(TABLE)
  for (const [from, target] of [['user_id','users'], ['integration_id','integrations']]) {
    if (!keys.some(row => row.from === from && row.table === target && row.to === 'id' && row.on_delete === 'CASCADE')) {
      missing.push(`foreign-key:${TABLE}.${from}`)
    }
  }
  return missing
}
