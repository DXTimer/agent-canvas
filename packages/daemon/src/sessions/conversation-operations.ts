import type { RuntimeEvent } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";

export type ConversationOperation = {
  id: string;
  sessionId: string;
  kind: "rewind";
  threadId: string;
  beforeTurnIds: string[];
  retainedTurnIds: string[];
  state: "dispatching" | "delivery_unknown" | "confirmed";
  createdAt: string;
  updatedAt: string;
  error?: string;
};

export function conversationOperations(
  db: SchemaDatabase,
  sessionId: string,
): ConversationOperation[] {
  return (
    db
      .prepare("SELECT record_json FROM conversation_operations WHERE session_id = ?")
      .all(sessionId) as { record_json: string }[]
  ).map((row) => JSON.parse(row.record_json) as ConversationOperation);
}

export function saveConversationOperation(
  db: SchemaDatabase,
  operation: ConversationOperation,
): void {
  db.prepare(
    "INSERT INTO conversation_operations(session_id, operation_id, record_json) VALUES (?, ?, ?) ON CONFLICT(session_id, operation_id) DO UPDATE SET record_json = excluded.record_json",
  ).run(operation.sessionId, operation.id, JSON.stringify(operation));
}

/** The caller holds a transaction. Only explicit native ancestry hides descendants. */
export function hideRewoundConversationTurns(
  db: SchemaDatabase,
  payload: {
    sessionId: string;
    threadId: string;
    beforeTurnIds?: string[];
    retainedTurnIds: string[];
  },
): void {
  const rows = db
    .prepare("SELECT event_json FROM conversation_items WHERE session_id = ?")
    .all(payload.sessionId) as { event_json: string }[];
  const events = rows.map((row) => JSON.parse(row.event_json) as RuntimeEvent);
  const retained = new Set(payload.retainedTurnIds);
  // A native fork may change the root thread while retaining canonical turn
  // identities. Only the captured before/after IDs identify removals across
  // those roots; do not infer membership by timestamp or equal message text.
  const before = payload.beforeTurnIds ? new Set(payload.beforeTurnIds) : undefined;
  const removedByThread = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.parentThreadId || !event.turnId || retained.has(event.turnId)) continue;
    const threadId = event.threadId ?? "";
    if (before ? !before.has(event.turnId) : threadId !== payload.threadId) continue;
    const removed = removedByThread.get(threadId) ?? new Set<string>();
    removed.add(event.turnId);
    removedByThread.set(threadId, removed);
  }
  const hiddenThreads = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const event of events) {
      if (
        !event.threadId ||
        event.threadId === payload.threadId ||
        hiddenThreads.has(event.threadId)
      )
        continue;
      if (
        event.parentThreadId &&
        (hiddenThreads.has(event.parentThreadId) ||
          (event.parentTurnId &&
            removedByThread.get(event.parentThreadId)?.has(event.parentTurnId)))
      ) {
        hiddenThreads.add(event.threadId);
        changed = true;
      }
    }
  }
  const insert = db.prepare(
    "INSERT OR IGNORE INTO conversation_hidden_turns(session_id, thread_id, turn_id, hidden_at) VALUES (?, ?, ?, ?)",
  );
  const timestamp = new Date().toISOString();
  for (const [threadId, removed] of removedByThread)
    for (const turnId of removed) insert.run(payload.sessionId, threadId, turnId, timestamp);
  for (const threadId of hiddenThreads) insert.run(payload.sessionId, threadId, "*", timestamp);
}
