import type { RuntimeEvent } from "@agent-canvas/shared";

const MAX_TEXT_BYTES = 8 * 1024;
const MAX_TOOL_BYTES = 2 * 1024;
function* parts(text: string, limit = MAX_TEXT_BYTES): Generator<string> {
  const bytes = Buffer.from(text);
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    yield bytes.subarray(start, end).toString("utf8");
    start = end;
  }
}

/** Preserve identified text across bounded transport frames, including snapshots. */
export function* runtimeEventChunks(event: RuntimeEvent): Generator<RuntimeEvent> {
  if (
    event.type === "message_chunk" &&
    event.itemId &&
    Buffer.byteLength(event.text) > MAX_TEXT_BYTES
  ) {
    let index = 0;
    for (const text of parts(event.text)) {
      yield {
        ...event,
        text,
        contentMode: index === 0 ? event.contentMode : "delta",
        ...(event.eventId ? { eventId: `${event.eventId}:part:${index}` } : {}),
      };
      index++;
    }
    return;
  }
  if (
    event.type === "tool_call" &&
    typeof event.output === "string" &&
    Buffer.byteLength(event.output) > MAX_TOOL_BYTES
  ) {
    let index = 0,
      consumed = 0;
    for (const output of parts(event.output, MAX_TOOL_BYTES)) {
      consumed += output.length;
      yield {
        ...event,
        output,
        status: consumed === event.output.length ? event.status : "in_progress",
        outputMode: index === 0 ? event.outputMode : "delta",
        ...(event.eventId ? { eventId: `${event.eventId}:part:${index}` } : {}),
      };
      index++;
    }
    return;
  }
  yield event;
}
