import type { SchemaDatabase } from "./migrations";

/** Historical rows stay intact; receipts never derive occurrence identity from text. */
export function migrateRuntimeEventAuthority(db: SchemaDatabase): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const columns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "runtime_summary_json"))
      db.exec("ALTER TABLE sessions ADD COLUMN runtime_summary_json TEXT");
    db.exec(`CREATE TABLE IF NOT EXISTS runtime_event_receipts (
      session_id TEXT NOT NULL, provider_instance_id TEXT NOT NULL, runtime_generation_id TEXT NOT NULL, event_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (session_id, provider_instance_id, runtime_generation_id, event_id)
    );
    CREATE TABLE IF NOT EXISTS runtime_active_work (
      session_id TEXT NOT NULL, kind TEXT NOT NULL, work_key TEXT NOT NULL, timestamp TEXT NOT NULL,
      PRIMARY KEY (session_id, kind, work_key)
    );
    INSERT OR IGNORE INTO runtime_event_receipts
      SELECT session_id, COALESCE(json_extract(event_json, '$.providerInstanceId'), ''),
        COALESCE(json_extract(event_json, '$.runtimeGenerationId'), ''), json_extract(event_json, '$.eventId'), seq FROM runtime_events
      WHERE json_extract(event_json, '$.eventId') IS NOT NULL;
    INSERT OR IGNORE INTO runtime_event_receipts
      SELECT runtime_events.session_id, COALESCE(json_extract(event_json, '$.providerInstanceId'), ''),
        COALESCE(json_extract(event_json, '$.runtimeGenerationId'), ''), json_extract(part.value, '$.eventId'), seq
      FROM runtime_events, json_each(event_json, '$.textBatch') AS part
      WHERE json_type(event_json, '$.textBatch') = 'array'
        AND json_type(part.value, '$.eventId') = 'text';
    INSERT OR IGNORE INTO runtime_event_receipts
      SELECT session_id, COALESCE(json_extract(event_json, '$.providerInstanceId'), ''),
        COALESCE(json_extract(event_json, '$.runtimeGenerationId'), ''), json_extract(event_json, '$.eventId'), last_sequence
      FROM conversation_items WHERE json_type(event_json, '$.eventId') = 'text';
    INSERT OR IGNORE INTO runtime_event_receipts
      SELECT conversation_items.session_id, COALESCE(json_extract(event_json, '$.providerInstanceId'), ''),
        COALESCE(json_extract(event_json, '$.runtimeGenerationId'), ''), json_extract(part.value, '$.eventId'), last_sequence
      FROM conversation_items, json_each(event_json, '$.textBatch') AS part
      WHERE json_type(event_json, '$.textBatch') = 'array' AND json_type(part.value, '$.eventId') = 'text';
    DELETE FROM fleet_bootstrap_cache;`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
