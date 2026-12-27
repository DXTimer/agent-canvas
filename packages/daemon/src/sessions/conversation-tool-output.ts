import type { RuntimeEvent, ToolOutputPage, ToolOutputReference } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";

export const TOOL_OUTPUT_INLINE_BYTES = 16 * 1024;
export const TOOL_OUTPUT_CHUNK_BYTES = 16 * 1024;
const PREVIEW_EDGE_BYTES = (TOOL_OUTPUT_INLINE_BYTES - 256) / 2;
type ToolEvent = Extract<RuntimeEvent, { type: "tool_call" }>;

function prefix(text: string, cap: number): string {
  const bytes = Buffer.from(text);
  let end = Math.min(bytes.length, cap);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}
function suffix(text: string, cap: number): string {
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - cap);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}
function previewEdge(text: string, first: boolean): string {
  const edge = first ? prefix : suffix;
  let low = 0,
    high = Math.min(Buffer.byteLength(text), PREVIEW_EDGE_BYTES);
  while (low < high) {
    const cap = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(edge(text, cap))) <= PREVIEW_EDGE_BYTES) low = cap;
    else high = cap - 1;
  }
  return edge(text, low);
}

/** Runs inside the item/receipt transaction. Only newly arrived bytes are appended. */
export function retainToolOutput(
  db: Pick<SchemaDatabase, "prepare">,
  key: string,
  previous: ToolEvent | undefined,
  event: ToolEvent,
  sequence: number,
): Pick<ToolEvent, "output" | "outputMode" | "outputRef"> {
  if (event.output === undefined)
    return { output: previous?.output, outputMode: "snapshot", outputRef: previous?.outputRef };
  // Portable imports already contain both the compact item and its chunks.
  if (event.outputRef)
    return { output: event.output, outputMode: "snapshot", outputRef: event.outputRef };
  const delta = event.outputMode === "delta" && typeof event.output === "string";
  const oldRef = delta ? previous?.outputRef : undefined;
  const format = typeof event.output === "string" ? "text" : "json";
  const incoming = format === "text" ? (event.output as string) : JSON.stringify(event.output);
  const text =
    delta && !oldRef && typeof previous?.output === "string"
      ? previous.output + incoming
      : incoming;
  const byteLength = (oldRef?.byteLength ?? 0) + Buffer.byteLength(text);
  if (!oldRef) {
    if (previous?.outputRef)
      db.prepare(
        "DELETE FROM conversation_tool_output_chunks WHERE session_id = ? AND item_key = ?",
      ).run(event.sessionId, key);
    if (
      byteLength <= TOOL_OUTPUT_INLINE_BYTES &&
      Buffer.byteLength(JSON.stringify(delta ? text : event.output)) <= TOOL_OUTPUT_INLINE_BYTES
    )
      return { output: delta ? text : event.output, outputMode: "snapshot", outputRef: undefined };
  }
  const version = oldRef?.version ?? sequence;
  let chunkCount = oldRef?.chunkCount ?? 0;
  const bytes = Buffer.from(text);
  const insert = db.prepare(`INSERT INTO conversation_tool_output_chunks
    (session_id, item_key, version, chunk_index, content) VALUES (?, ?, ?, ?, ?)`);
  for (let start = 0; start < bytes.length; ) {
    let end = Math.min(bytes.length, start + TOOL_OUTPUT_CHUNK_BYTES);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    insert.run(
      event.sessionId,
      key,
      version,
      chunkCount++,
      bytes.subarray(start, end).toString("utf8"),
    );
    start = end;
  }
  const oldPreview =
    typeof previous?.output === "string" ? Buffer.from(previous.output) : Buffer.alloc(0);
  const head = oldRef
    ? oldPreview.subarray(0, oldRef.headBytes).toString("utf8")
    : previewEdge(text, true);
  const oldTail = oldRef?.tailBytes ? oldPreview.subarray(-oldRef.tailBytes).toString("utf8") : "";
  const tail = previewEdge(oldTail + text, false);
  const outputRef: ToolOutputReference = {
    id: key,
    version,
    byteLength,
    format: oldRef?.format ?? format,
    chunkCount,
    headBytes: Buffer.byteLength(head),
    tailBytes: Buffer.byteLength(tail),
  };
  return {
    output: `${head}\n… [${byteLength} bytes; full output available]\n${tail}`,
    outputMode: "snapshot",
    outputRef,
  };
}

/** Imports must fail atomically rather than leave readable previews with missing output. */
export function assertToolOutputReference(
  db: Pick<SchemaDatabase, "prepare">,
  sessionId: string,
  key: string,
  event: ToolEvent,
): void {
  const ref = event.outputRef;
  if (!ref) return;
  if (
    ref.id !== key ||
    !["text", "json"].includes(ref.format) ||
    ![ref.version, ref.byteLength, ref.chunkCount, ref.headBytes, ref.tailBytes].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    ref.chunkCount < 1
  )
    throw new Error("Invalid retained tool output reference.");
  const counts = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(length(CAST(content AS BLOB))), 0) AS bytes,
    MIN(chunk_index) AS first, MAX(chunk_index) AS last, MAX(length(CAST(content AS BLOB))) AS largest
    FROM conversation_tool_output_chunks WHERE session_id = ? AND item_key = ? AND version = ?`,
    )
    .get(sessionId, key, ref.version) as {
    n: number;
    bytes: number;
    first: number;
    last: number;
    largest: number;
  };
  if (
    counts.n !== ref.chunkCount ||
    counts.bytes !== ref.byteLength ||
    counts.first !== 0 ||
    counts.last !== ref.chunkCount - 1 ||
    counts.largest > TOOL_OUTPUT_CHUNK_BYTES
  )
    throw new Error("Conversation history is missing retained tool output chunks.");
}

/** At most 64 KiB per request; never assembles the full result on the daemon thread. */
export function conversationToolOutputPage(
  db: SchemaDatabase,
  input: { sessionId: string; outputId: string; version: number; afterChunk?: number },
): ToolOutputPage | undefined {
  const row = db
    .prepare(
      `SELECT item.event_json FROM conversation_items item
    WHERE item.session_id = ? AND item.item_key = ?
    AND NOT EXISTS (SELECT 1 FROM conversation_hidden_turns h WHERE h.session_id = item.session_id
      AND h.thread_id = COALESCE(json_extract(item.event_json, '$.threadId'), '')
      AND (h.turn_id = '*' OR h.turn_id = json_extract(item.event_json, '$.turnId')))`,
    )
    .get(input.sessionId, input.outputId) as { event_json: string } | undefined;
  const event = row && (JSON.parse(row.event_json) as ToolEvent);
  const ref = event?.outputRef;
  if (!ref || ref.version !== input.version || event?.type !== "tool_call") return undefined;
  const after = input.afterChunk ?? -1;
  if (!Number.isSafeInteger(after) || after < -1 || !Number.isSafeInteger(input.version))
    throw new Error("Invalid tool output cursor.");
  const rows = db
    .prepare(
      `SELECT chunk_index, content FROM conversation_tool_output_chunks
    WHERE session_id = ? AND item_key = ? AND version = ? AND chunk_index > ?
    ORDER BY chunk_index LIMIT 5`,
    )
    .all(input.sessionId, input.outputId, ref.version, after) as {
    chunk_index: number;
    content: string;
  }[];
  const page = rows.slice(0, 4);
  return {
    text: page.map((row) => row.content).join(""),
    byteLength: ref.byteLength,
    format: ref.format,
    ...(rows.length > 4 ? { afterChunk: page.at(-1)!.chunk_index } : {}),
  };
}
