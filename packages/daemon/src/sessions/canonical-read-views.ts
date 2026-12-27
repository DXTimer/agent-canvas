import type { RuntimeEvent, NormalizedEventRecord } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import { projectRuntimeEvent } from "./provider-runtime/normalized-event-projection";
import { retainedRuntimeEvents } from "./conversation-history-policy";

export function canonicalTurnAssistantOutput(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
  turnId: string,
): string {
  return canonicalSessionEvents(db, sessionId)
    .filter(
      (event) =>
        event.turnId === turnId &&
        !event.parentThreadId &&
        event.type === "message_chunk" &&
        event.role === "assistant" &&
        !event.parentToolUseId,
    )
    .map((event) => (event.type === "message_chunk" ? event.text : ""))
    .join("");
}

/** Durable identified snapshots, rather than the token-limited live replay tail. */
export function canonicalSessionEvents(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
  limit = 2000,
): RuntimeEvent[] {
  return retainedRuntimeEvents(db, sessionId, limit).map((item) => item.event);
}

/** Turn correlation needs boundaries, never message or tool payloads. */
export function canonicalRootTurnHistory(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
  runtimeGenerationId?: string,
  limit = 64,
): { turnId: string; timestamp: string; runtimeGenerationId?: string }[] {
  const rows = db
    .prepare(
      `SELECT json_extract(event_json, '$.turnId') AS turnId,
        json_extract(event_json, '$.timestamp') AS timestamp,
        json_extract(event_json, '$.runtimeGenerationId') AS runtimeGenerationId
      FROM conversation_items
      WHERE session_id = ? AND json_extract(event_json, '$.type') = 'turn_started'
        AND COALESCE(json_extract(event_json, '$.parentThreadId'), '') = ''
        AND json_extract(event_json, '$.runtimeGenerationId') IS ?
      ORDER BY last_sequence DESC LIMIT ?`,
    )
    .all(sessionId, runtimeGenerationId ?? null, limit) as {
    turnId: string;
    timestamp: string;
    runtimeGenerationId: string | null;
  }[];
  return rows.reverse().map((row) => ({
    turnId: row.turnId,
    timestamp: row.timestamp,
    ...(row.runtimeGenerationId === null ? {} : { runtimeGenerationId: row.runtimeGenerationId }),
  }));
}

/** Explicit read-only compatibility view for the existing review response shape. */
export function canonicalReviewEvents(db: Pick<SchemaDatabase, "prepare">, sessionId: string) {
  const events = canonicalSessionEvents(db, sessionId);
  const projected: NormalizedEventRecord[] = [];
  for (const [index, event] of events.entries()) {
    if (event.parentThreadId || (event.type === "message_chunk" && event.parentToolUseId)) continue;
    const view = projectRuntimeEvent(event);
    if (view)
      projected.push({
        ...view,
        id: `runtime-view:${event.eventId ?? index}`,
        sessionId,
        timestamp: event.timestamp,
      });
    if (event.type === "turn_finished" && event.assistantTextSnapshot !== undefined)
      projected.push({
        id: `runtime-final:${event.turnId ?? index}`,
        sessionId,
        timestamp: event.timestamp,
        type: "message",
        level: "info",
        summary: "Assistant message.",
        body: event.assistantTextSnapshot,
      });
  }
  return { events: projected, truncated: events.length === 2000 };
}

export function canonicalAssistantOutput(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
): string {
  const events = canonicalSessionEvents(db, sessionId).filter(
    (event) => !event.parentThreadId && !(event.type === "message_chunk" && event.parentToolUseId),
  );
  let lastStart = -1;
  for (let i = events.length - 1; i >= 0; i--)
    if (events[i]?.type === "turn_started") {
      lastStart = i;
      break;
    }
  const turnId = events[lastStart]?.turnId;
  const turn = events
    .slice(Math.max(0, lastStart))
    .filter((event) => !turnId || event.turnId === turnId);
  const final = [...turn].reverse().find((event) => event.type === "turn_finished");
  if (final?.type === "turn_finished" && final.assistantTextSnapshot !== undefined)
    return final.assistantTextSnapshot;
  return turn
    .filter((event) => event.type === "message_chunk" && event.role === "assistant")
    .map((event) => (event.type === "message_chunk" ? event.text : ""))
    .join("");
}
