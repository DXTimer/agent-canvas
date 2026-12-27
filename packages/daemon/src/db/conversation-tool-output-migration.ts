import type { SchemaDatabase } from "./migrations";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { retainToolOutput } from "../sessions/conversation-tool-output";

export function migrateConversationToolOutput(db: SchemaDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_tool_output_chunks (
    session_id TEXT NOT NULL, item_key TEXT NOT NULL, version INTEGER NOT NULL,
    chunk_index INTEGER NOT NULL, content TEXT NOT NULL,
    PRIMARY KEY(session_id, item_key, version, chunk_index)
  );
  CREATE INDEX IF NOT EXISTS conversation_tool_output_chunks_relocation_page
    ON conversation_tool_output_chunks(session_id);`);
  let cursor = 0;
  for (;;) {
    const rows = db
      .prepare(
        `SELECT rowid AS cursor, session_id, item_key, last_sequence, event_json
      FROM conversation_items WHERE rowid > ? AND length(CAST(event_json AS BLOB)) > 16384
        AND json_extract(event_json, '$.type') = 'tool_call'
      ORDER BY rowid LIMIT 64`,
      )
      .all(cursor) as {
      cursor: number;
      session_id: string;
      item_key: string;
      last_sequence: number;
      event_json: string;
    }[];
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.cursor;
      const event = JSON.parse(row.event_json) as Extract<RuntimeEvent, { type: "tool_call" }>;
      if (event.outputRef) continue;
      const retained = retainToolOutput(
        db,
        row.item_key,
        undefined,
        { ...event, outputMode: "snapshot" },
        row.last_sequence,
      );
      if (retained.outputRef)
        db.prepare(
          "UPDATE conversation_items SET event_json = ? WHERE session_id = ? AND item_key = ?",
        ).run(JSON.stringify({ ...event, ...retained }), row.session_id, row.item_key);
    }
  }
}
