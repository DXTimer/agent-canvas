import {
  canonicalWorkflowJson,
  type RuntimeEvent,
  type ToolOutputReference,
} from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import { conversationEventFromRow } from "../sessions/conversation-history-policy";
import { portableConversationHistory } from "./conversation-history-tables";

type IdentityDatabase = Pick<SchemaDatabase, "prepare">;
type IdentityRow = Record<string, unknown>;
type Tool = Extract<RuntimeEvent, { type: "tool_call" }>;
const canonical = (value: unknown) => canonicalWorkflowJson(portableConversationHistory(value));

function eventFromRow(db: IdentityDatabase, row: IdentityRow): RuntimeEvent {
  const event = JSON.parse(String(row.event_json)) as RuntimeEvent & {
    assistantTextItemKey?: string;
  };
  if (event.type !== "turn_finished" || event.assistantTextItemKey === undefined) return event;
  const reply = db
    .prepare(
      "SELECT json_extract(event_json, '$.text') AS text FROM conversation_items WHERE session_id = ? AND item_key = ?",
    )
    .get(row.session_id, event.assistantTextItemKey) as { text?: unknown } | undefined;
  return conversationEventFromRow({
    event_json: String(row.event_json),
    assistant_text_snapshot: reply?.text,
  });
}

/** Seek bounded pages; text comparisons never assemble the stored bulk body. */
function* outputChunks(db: IdentityDatabase, sessionId: unknown, ref: ToolOutputReference) {
  const query = db.prepare(`SELECT chunk_index, content FROM conversation_tool_output_chunks
    WHERE session_id = ? AND item_key = ? AND version = ? AND chunk_index > ?
    ORDER BY chunk_index LIMIT 16`);
  let index = 0,
    bytes = 0;
  for (;;) {
    const page = query.all(sessionId, ref.id, ref.version, index - 1) as {
      chunk_index: number;
      content: string;
    }[];
    if (!page.length) break;
    for (const row of page) {
      if (row.chunk_index !== index++)
        throw new Error("Conversation history is missing retained tool output chunks.");
      bytes += Buffer.byteLength(row.content);
      yield row.content;
    }
  }
  if (index !== ref.chunkCount || bytes !== ref.byteLength)
    throw new Error("Conversation history is missing retained tool output chunks.");
}

function matchesInlineOutput(
  db: IdentityDatabase,
  sessionId: unknown,
  ref: ToolOutputReference,
  output: unknown,
): boolean {
  if (output === undefined || (typeof output === "string") !== (ref.format === "text"))
    return false;
  const text = typeof output === "string" ? output : JSON.stringify(output);
  if (Buffer.byteLength(text) === ref.byteLength) {
    let offset = 0,
      matches = true;
    for (const chunk of outputChunks(db, sessionId, ref)) {
      if (text.slice(offset, offset + chunk.length) !== chunk) {
        matches = false;
        break;
      }
      offset += chunk.length;
    }
    if (matches && offset === text.length) return true;
  }
  if (ref.format !== "json") return false;
  // Preserve the existing object-key-order-insensitive identity semantics.
  // Only differently serialized structured results need full JSON decoding.
  return (
    canonical(JSON.parse([...outputChunks(db, sessionId, ref)].join(""))) === canonical(output)
  );
}

export function samePortableConversationItem(
  db: IdentityDatabase,
  left: IdentityRow,
  right: IdentityRow,
): boolean {
  const a = eventFromRow(db, left),
    b = eventFromRow(db, right);
  if (a.type !== "tool_call" || b.type !== "tool_call") return canonical(a) === canonical(b);
  // Canonical items are snapshots; older backups may omit the explicit marker.
  const normalize = (event: Tool) => ({ ...event, outputMode: "snapshot" as const });
  if (Boolean(a.outputRef) === Boolean(b.outputRef))
    return canonical(normalize(a)) === canonical(normalize(b));
  const { output: aOutput, outputRef: aRef, ...aMetadata } = normalize(a);
  const { output: bOutput, outputRef: bRef, ...bMetadata } = normalize(b);
  if (canonical(aMetadata) !== canonical(bMetadata)) return false;
  const retained = aRef
    ? { row: left, ref: aRef, output: bOutput }
    : { row: right, ref: bRef!, output: aOutput };
  return matchesInlineOutput(db, retained.row.session_id, retained.ref, retained.output);
}
