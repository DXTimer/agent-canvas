import type { RuntimeEvent } from "@agent-canvas/shared";
import type { SchemaDatabase } from "./migrations";
import {
  retainConversationEvent,
  retainedConversationEvent,
} from "../sessions/conversation-history-policy";

/** Boot-only; each rewrite is idempotent after an interrupted upgrade. */
export function migrateLeanConversationHistory(db: SchemaDatabase): void {
  db.exec(`CREATE INDEX IF NOT EXISTS conversation_items_reply_refs
    ON conversation_items(session_id, json_extract(event_json, '$.assistantTextItemKey'))
    WHERE json_extract(event_json, '$.type') = 'turn_finished';
    CREATE INDEX IF NOT EXISTS conversation_items_usage
    ON conversation_items(session_id, last_sequence)
    WHERE json_extract(event_json, '$.type') = 'usage';`);
  db.exec(`INSERT INTO conversation_state(session_id, last_sequence)
    SELECT session_id, MAX(seq) FROM runtime_events WHERE 1 GROUP BY session_id
    ON CONFLICT(session_id) DO UPDATE SET last_sequence = MAX(conversation_state.last_sequence, excluded.last_sequence);`);
  let cursor = 0;
  for (;;) {
    const rows = db
      .prepare(
        `SELECT rowid AS cursor, session_id, item_key, event_json FROM conversation_items
      WHERE rowid > ? AND (json_extract(event_json, '$.type') IN ('session_status', 'notice', 'runtime_observation')
        OR (json_extract(event_json, '$.type') = 'turn_finished' AND json_extract(event_json, '$.assistantTextSnapshot') IS NOT NULL))
      ORDER BY rowid LIMIT 128`,
      )
      .all(cursor) as {
      cursor: number;
      session_id: string;
      item_key: string;
      event_json: string;
    }[];
    if (!rows.length) break;
    for (const row of rows) {
      const event = JSON.parse(row.event_json) as RuntimeEvent;
      if (!retainConversationEvent(event))
        db.prepare("DELETE FROM conversation_items WHERE session_id = ? AND item_key = ?").run(
          row.session_id,
          row.item_key,
        );
      else {
        const retained = retainedConversationEvent(db, event);
        if (retained !== event)
          db.prepare(
            "UPDATE conversation_items SET event_json = ? WHERE session_id = ? AND item_key = ?",
          ).run(JSON.stringify(retained), row.session_id, row.item_key);
      }
      cursor = row.cursor;
    }
  }
  // Remove only rows whose durable projection receipt proves they were applied.
  // Legacy bundles without that proof remain available as compatibility history.
  db.exec(`DELETE FROM runtime_events WHERE json_extract(event_json, '$.eventId') IS NOT NULL
    AND EXISTS (SELECT 1 FROM conversation_event_receipts receipt
      WHERE receipt.session_id = runtime_events.session_id AND receipt.event_id = CASE
        WHEN COALESCE(json_extract(runtime_events.event_json, '$.runtimeGenerationId'), '') <> ''
        THEN json_array(json_extract(runtime_events.event_json, '$.providerInstanceId'),
          json_extract(runtime_events.event_json, '$.runtimeGenerationId'), json_extract(runtime_events.event_json, '$.eventId'))
        ELSE json_extract(runtime_events.event_json, '$.eventId') END);`);
}
