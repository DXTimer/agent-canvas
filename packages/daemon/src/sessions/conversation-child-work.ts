import type { SchemaDatabase } from "../db/migrations";

/** Ask SQLite for one live native child; never truncate history and infer idleness. */
export function conversationHasActiveChildWork(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
): boolean {
  return Boolean(
    db
      .prepare(
        `
    SELECT 1 FROM conversation_items active
    WHERE active.session_id = ?
    AND NOT EXISTS (
      SELECT 1 FROM conversation_hidden_turns hidden
      WHERE hidden.session_id = active.session_id
        AND hidden.thread_id = COALESCE(json_extract(active.event_json, '$.threadId'), '')
        AND (hidden.turn_id = '*' OR hidden.turn_id = json_extract(active.event_json, '$.turnId'))
    )
    AND (
      (json_extract(active.event_json, '$.type') = 'turn_started'
        AND json_extract(active.event_json, '$.parentThreadId') IS NOT NULL
        AND json_extract(active.event_json, '$.turnId') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM conversation_items terminal
          WHERE terminal.session_id = active.session_id
            AND json_extract(terminal.event_json, '$.type') = 'turn_finished'
            AND COALESCE(json_extract(terminal.event_json, '$.threadId'), '') = COALESCE(json_extract(active.event_json, '$.threadId'), '')
            AND json_extract(terminal.event_json, '$.turnId') = json_extract(active.event_json, '$.turnId')
        ))
      OR (json_extract(active.event_json, '$.type') = 'child_work_status'
        AND json_extract(active.event_json, '$.status') IN ('in_progress', 'paused')
        AND NOT EXISTS (
          SELECT 1 FROM conversation_items newer
          WHERE newer.session_id = active.session_id
            AND json_extract(newer.event_json, '$.type') = 'child_work_status'
            AND COALESCE(json_extract(newer.event_json, '$.threadId'), '') = COALESCE(json_extract(active.event_json, '$.threadId'), '')
            AND json_extract(newer.event_json, '$.workId') = json_extract(active.event_json, '$.workId')
            AND newer.last_sequence > active.last_sequence
        ))
    ) LIMIT 1
  `,
      )
      .get(sessionId),
  );
}
