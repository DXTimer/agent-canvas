// The 15 assistant chunks below retain the exact text, recorded order and event
// timestamps from repeat-public-047be9a8, session 073ecb23-ebdd-44c6-8ad8-944f34296e85.
// Raw SDK frames were not retained. These reconstructed SDK-shaped messages are
// deterministic test inputs, NOT a raw provider trace or fresh provider acceptance.
// The separate native assistant artifact supplied the complete final text below.
export const exhaustionChunks = [
  ["2026-09-12T10:23:33.026Z", "<workflow-"],
  ["2026-09-12T10:23:33.729Z", "result>{"],
  ["2026-09-12T10:23:33.729Z", '"version'],
  ["2026-09-12T10:23:33.765Z", '":1'],
  ["2026-09-12T10:23:33.766Z", ',"status":"succ'],
  ["2026-09-12T10:23:33.766Z", 'eeded","summ'],
  ["2026-09-12T10:23:33.805Z", '":"continue","nextTo'],
  ["2026-09-12T10:23:33.766Z", 'ary":"Process'],
  ["2026-09-12T10:23:33.766Z", "ed token round-1; sign"],
  ["2026-09-12T10:23:33.766Z", "aling continue with"],
  ["2026-09-12T10:23:33.879Z", 'ken":"round-2"}'],
  ["2026-09-12T10:23:33.766Z", " n"],
  ["2026-09-12T10:23:33.917Z", "}</workflow-result>"],
  ["2026-09-12T10:23:33.766Z", 'extToken round-2.","'],
  ["2026-09-12T10:23:33.766Z", 'outputs":{"status'],
] as const;

export const exhaustionFinalText =
  '<workflow-result>{"version":1,"status":"succeeded","summary":"Processed token round-1; signaling continue with nextToken round-2.","outputs":{"status":"continue","nextToken":"round-2"}}</workflow-result>';

export function exhaustionSdkMessages() {
  const chunks = exhaustionChunks.map(([timestamp, text]) => ({
    timestamp,
    message: {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    },
  }));
  return [
    {
      timestamp: "2026-09-12T10:23:33.000Z",
      message: {
        type: "stream_event",
        event: { type: "message_start", message: { id: "exhaustion-root" } },
      },
    },
    ...chunks.slice(0, -1),
    {
      timestamp: "2026-09-12T10:23:34.002Z",
      message: {
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "exhaustion-root", content: [{ type: "text", text: exhaustionFinalText }] },
      },
    },
    // The recorded final-text mismatch notice precedes the last delayed chunk.
    ...chunks.slice(-1),
    {
      timestamp: "2026-09-12T10:23:34.002Z",
      message: { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn" },
    },
  ];
}
