import type { RuntimeEvent, SequencedRuntimeEvent } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";

/** Progress belongs to live replay/state; retain failures, terminal outcomes and response receipts. */
export function retainConversationEvent(event: RuntimeEvent): boolean {
  if (event.type === "runtime_observation") return false;
  if (event.type === "session_status")
    return ["stopped", "failed", "finished"].includes(event.status);
  if (event.type === "notice")
    return (
      !!event.providerResponse ||
      !!event.resolvedProviderRequestId ||
      event.level === "warning" ||
      event.level === "error"
    );
  return true;
}

// All callers use these fixed aliases. Resolve references in the page query,
// rather than issuing another query for every completed turn.
export const CONVERSATION_REPLY_JOIN = `LEFT JOIN conversation_items reply
  ON reply.session_id = item.session_id
  AND reply.item_key = json_extract(item.event_json, '$.assistantTextItemKey')`;
export const CONVERSATION_EVENT_COLUMNS = `item.event_json,
  json_extract(reply.event_json, '$.text') AS assistant_text_snapshot`;

export function conversationEventFromRow(row: {
  event_json: string;
  assistant_text_snapshot?: unknown;
}): RuntimeEvent {
  const event = JSON.parse(row.event_json) as RuntimeEvent & { assistantTextItemKey?: string };
  if (event.type !== "turn_finished" || event.assistantTextItemKey === undefined) return event;
  if (typeof row.assistant_text_snapshot !== "string")
    throw new Error("Retained final reply has a missing message reference.");
  const { assistantTextItemKey: _reference, ...rest } = event;
  return { ...rest, assistantTextSnapshot: row.assistant_text_snapshot };
}

/** Durable semantic history; legacy portable bundles may contain only their old replay rows. */
export function retainedRuntimeEvents(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
  limit: number,
  afterSequence?: number,
): SequencedRuntimeEvent[] {
  const rows = db
    .prepare(
      `SELECT item.first_sequence, item.last_sequence,
      ${CONVERSATION_EVENT_COLUMNS}
    FROM conversation_items item ${CONVERSATION_REPLY_JOIN}
    WHERE item.session_id = ? AND item.last_sequence > ?
    ORDER BY item.last_sequence ${afterSequence === undefined ? "DESC" : "ASC"} LIMIT ?`,
    )
    .all(sessionId, afterSequence ?? -1, limit) as {
    first_sequence: number;
    last_sequence: number;
    event_json: string;
    assistant_text_snapshot?: unknown;
  }[];
  if (
    !rows.length &&
    !db.prepare("SELECT 1 FROM conversation_items WHERE session_id = ? LIMIT 1").get(sessionId)
  ) {
    const legacy = db
      .prepare(
        `SELECT seq, event_json FROM runtime_events
      WHERE session_id = ? AND seq > ? ORDER BY seq ${afterSequence === undefined ? "DESC" : "ASC"} LIMIT ?`,
      )
      .all(sessionId, afterSequence ?? -1, limit) as { seq: number; event_json: string }[];
    if (afterSequence === undefined) legacy.reverse();
    return legacy.map((row) => ({
      sequence: row.seq,
      event: JSON.parse(row.event_json) as RuntimeEvent,
    }));
  }
  if (afterSequence === undefined) rows.reverse();
  return rows.map((row) => ({ sequence: row.last_sequence, event: conversationEventFromRow(row) }));
}

/** Only an explicit native final-answer marker establishes this identity. */
export function nativeFinalReply(
  db: Pick<SchemaDatabase, "prepare">,
  event: Extract<RuntimeEvent, { type: "turn_finished" }>,
): { item_key: string; text: string } | undefined {
  if (!event.turnId) return undefined;
  return db
    .prepare(
      `SELECT item_key, json_extract(event_json, '$.text') AS text
    FROM conversation_items
    WHERE session_id = ?
      AND COALESCE(json_extract(event_json, '$.threadId'), '') = ?
      AND json_extract(event_json, '$.turnId') = ?
      AND json_extract(event_json, '$.runtimeGenerationId') IS ?
      AND json_extract(event_json, '$.providerInstanceId') = ?
      AND COALESCE(json_extract(event_json, '$.parentThreadId'), '') = ?
      AND json_extract(event_json, '$.type') = 'message_chunk'
      AND json_extract(event_json, '$.role') = 'assistant'
      AND json_extract(event_json, '$.messagePhase') = 'final_answer'
      AND COALESCE(json_extract(event_json, '$.parentToolUseId'), '') = ''
    ORDER BY last_sequence DESC LIMIT 1`,
    )
    .get(
      event.sessionId,
      event.threadId ?? "",
      event.turnId,
      event.runtimeGenerationId ?? null,
      event.providerInstanceId,
      event.parentThreadId ?? "",
    ) as { item_key: string; text: string } | undefined;
}

/** The wire event stays unchanged. Storage can share an exact, already retained message. */
export function retainedConversationEvent(
  db: Pick<SchemaDatabase, "prepare">,
  event: RuntimeEvent & { assistantTextItemKey?: string },
): RuntimeEvent & { assistantTextItemKey?: string } {
  if (event.type !== "turn_finished" || !event.turnId) return event;
  if (event.assistantTextItemKey !== undefined) return event;
  if (event.assistantTextSnapshot === undefined) {
    const final = nativeFinalReply(db, event);
    return final ? { ...event, assistantTextItemKey: final.item_key } : event;
  }
  const message = db
    .prepare(
      `SELECT item_key FROM conversation_items
    WHERE session_id = ? AND json_extract(event_json, '$.type') = 'message_chunk'
      AND COALESCE(json_extract(event_json, '$.threadId'), '') = ?
      AND json_extract(event_json, '$.turnId') = ?
      AND json_extract(event_json, '$.role') = 'assistant'
      AND json_extract(event_json, '$.runtimeGenerationId') IS ?
      AND json_extract(event_json, '$.providerInstanceId') = ?
      AND COALESCE(json_extract(event_json, '$.parentThreadId'), '') = ?
      AND COALESCE(json_extract(event_json, '$.parentToolUseId'), '') = ''
      AND json_extract(event_json, '$.text') = ?
    ORDER BY first_sequence DESC LIMIT 1`,
    )
    .get(
      event.sessionId,
      event.threadId ?? "",
      event.turnId,
      event.runtimeGenerationId ?? null,
      event.providerInstanceId,
      event.parentThreadId ?? "",
      event.assistantTextSnapshot,
    ) as { item_key: string } | undefined;
  if (!message) return event;
  const { assistantTextSnapshot: _text, ...metadata } = event;
  return { ...metadata, assistantTextItemKey: message.item_key };
}

/** Copy on write: late transcript corrections cannot change a recorded final answer. */
export function preserveReferencedReply(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
  itemKey: string,
  previous: RuntimeEvent | undefined,
  next: RuntimeEvent,
): void {
  if (
    previous?.type !== "message_chunk" ||
    next.type !== "message_chunk" ||
    previous.text === next.text
  )
    return;
  db.prepare(
    `UPDATE conversation_items
    SET event_json = json_remove(json_set(event_json, '$.assistantTextSnapshot', ?), '$.assistantTextItemKey')
    WHERE session_id = ? AND json_extract(event_json, '$.type') = 'turn_finished'
      AND json_extract(event_json, '$.assistantTextItemKey') = ?`,
  ).run(previous.text, sessionId, itemKey);
}
