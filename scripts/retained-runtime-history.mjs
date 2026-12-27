import {
  retainedRuntimeEvents,
  conversationEventFromRow,
  CONVERSATION_EVENT_COLUMNS,
  CONVERSATION_REPLY_JOIN,
} from "../packages/daemon/src/sessions/conversation-history-policy.ts";

// Acceptance reads use the same final-reply decoding as the service. A SQL
// replay tail is no longer written by live canonical admission.
export function readRetainedRuntimeHistory(db, sessionId, limit = 10000) {
  return retainedRuntimeEvents(db, sessionId, limit).map(({ sequence, event }) => ({
    seq: sequence,
    timestamp: event.timestamp,
    event,
  }));
}

export function readRecentRetainedRuntimeHistory(db, limit = 80) {
  return db
    .prepare(
      `SELECT item.last_sequence AS seq, ${CONVERSATION_EVENT_COLUMNS}
      FROM conversation_items item ${CONVERSATION_REPLY_JOIN}
      ORDER BY item.rowid DESC LIMIT ?`,
    )
    .all(limit)
    .reverse()
    .map((row) => ({ seq: row.seq, event: conversationEventFromRow(row) }));
}
