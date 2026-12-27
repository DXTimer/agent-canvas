import type { RuntimeEvent } from "@agent-canvas/shared";
import { runtimeEventBase } from "./codex-app-server/codex-notification-mappers";
import type { RuntimeEventEnvelope } from "./runtime-event-mappers";
import { stableId } from "../../system/ids";

/** The native saved transcript is authoritative; terminal redraws are not messages. */
export function mapCodexRolloutEntry(
  entry: Record<string, unknown>,
  envelope: RuntimeEventEnvelope,
  threadId: string,
  previousTurnId?: string,
): RuntimeEvent[] {
  const payload = entry.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object") return [];
  const metadata = payload.internal_chat_message_metadata_passthrough as
    | Record<string, unknown>
    | undefined;
  const turnId =
    typeof payload.turn_id === "string"
      ? payload.turn_id
      : typeof metadata?.turn_id === "string"
        ? metadata.turn_id
        : previousTurnId;
  const base = { ...runtimeEventBase(envelope), threadId, ...(turnId ? { turnId } : {}) };
  if (entry.type === "event_msg") {
    if (payload.type === "task_started" && turnId)
      return [{ ...base, type: "turn_started", turnId }];
    if (["task_complete", "task_completed", "turn_aborted"].includes(String(payload.type)))
      return [
        {
          ...base,
          type: "turn_finished",
          stopReason: payload.type === "turn_aborted" ? "interrupted" : "completed",
          ...(typeof payload.last_agent_message === "string" && payload.type !== "turn_aborted"
            ? { assistantTextSnapshot: payload.last_agent_message }
            : {}),
        },
      ];
    return [];
  }
  if (
    entry.type !== "response_item" ||
    payload.type !== "message" ||
    !["assistant", "user"].includes(String(payload.role))
  )
    return [];
  const text = Array.isArray(payload.content)
    ? payload.content
        .filter((part) => part && typeof part === "object" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
    : "";
  if (!text || (payload.role === "user" && !entry.metadata)) return [];
  const itemId =
    typeof payload.id === "string"
      ? payload.id
      : `${turnId ?? threadId}:${payload.role}:${stableId(envelope.rawRef ?? envelope.timestamp)}`;
  const messagePhase = payload.phase ?? payload.channel;
  return [
    {
      ...base,
      type: "message_chunk",
      role: payload.role as "user" | "assistant",
      text,
      ...(messagePhase === "commentary" ||
      messagePhase === "final_answer" ||
      messagePhase === "final"
        ? { messagePhase: messagePhase === "final" ? ("final_answer" as const) : messagePhase }
        : {}),
      itemId,
      streamId: itemId,
      contentMode: "snapshot",
    },
  ];
}
