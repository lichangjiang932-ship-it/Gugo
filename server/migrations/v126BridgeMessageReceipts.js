import { collectBridgeReceiptSchemaProblems } from '../bridgeReceiptSchemaContract.js'
import { databaseSchemaIncompleteError } from '../dbSchemaErrors.js'

export function migrateToV126(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bridge_message_receipts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      external_user_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      binding_hash TEXT NOT NULL,
      provider_message_id TEXT,
      is_group INTEGER NOT NULL DEFAULT 0,
      parking_id TEXT,
      channel_id TEXT,
      message_id TEXT,
      state TEXT NOT NULL CHECK (state IN ('dispatching','parked','waiting','sending','sent','blocked','unavailable','unknown')),
      reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_id, integration_id, provider, chat_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_receipts_pending
      ON bridge_message_receipts(user_id, integration_id, provider, state, created_at);
    CREATE INDEX IF NOT EXISTS idx_bridge_receipts_parking
      ON bridge_message_receipts(user_id, parking_id);
  `)
  const missing = collectBridgeReceiptSchemaProblems(db)
  if (missing.length) throw databaseSchemaIncompleteError({ expectedVersion: 126, stage: 'migration-v126', missing })
}
