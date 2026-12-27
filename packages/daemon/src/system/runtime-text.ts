/** Exact native message identity folding for derived consumers, including legacy chunks. */
export type RuntimeTextEvent = {
  type: string;
  role?: string;
  text?: string;
  eventId?: string;
  providerInstanceId?: string;
  runtimeGenerationId?: string;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  streamId?: string;
  parentThreadId?: string;
  parentToolUseId?: string;
  contentMode?: "delta" | "snapshot";
  assistantTextSnapshot?: string;
};

export function createRuntimeTextAccumulator(role: "assistant" | "user" | "thought" = "assistant") {
  const parts = new Map<string, string>();
  const seen = new Set<string>();
  let snapshot: string | undefined;
  let turnId: string | undefined;
  let legacyIndex = 0;
  return {
    reset(nextTurnId?: string) {
      parts.clear();
      seen.clear();
      snapshot = undefined;
      turnId = nextTurnId;
      legacyIndex = 0;
    },
    add(event: RuntimeTextEvent) {
      if (event.parentThreadId || event.parentToolUseId) return;
      if (turnId && event.turnId && turnId !== event.turnId) return;
      if (event.type === "turn_finished" && role === "assistant") {
        if (event.assistantTextSnapshot !== undefined) snapshot = event.assistantTextSnapshot;
        return;
      }
      if (event.type !== "message_chunk" || event.role !== role) return;
      const occurrence = event.eventId
        ? JSON.stringify([event.providerInstanceId, event.runtimeGenerationId, event.eventId])
        : undefined;
      if (occurrence && seen.has(occurrence)) return;
      if (occurrence) seen.add(occurrence);
      const key =
        event.itemId || event.streamId
          ? JSON.stringify([
              event.providerInstanceId ?? "",
              event.runtimeGenerationId ?? "",
              event.threadId ?? "",
              event.turnId ?? "",
              event.itemId ?? "",
              event.streamId ?? "",
            ])
          : `legacy:${legacyIndex++}`;
      parts.set(
        key,
        event.contentMode === "snapshot"
          ? (event.text ?? "")
          : (parts.get(key) ?? "") + (event.text ?? ""),
      );
    },
    text() {
      return snapshot ?? [...parts.values()].join("");
    },
  };
}

export type RuntimeTextAccumulator = ReturnType<typeof createRuntimeTextAccumulator>;

export function runtimeTextTurns(
  events: readonly RuntimeTextEvent[],
  includeThoughts = false,
): Array<{ role: "user" | "assistant" | "thought"; text: string }> {
  const turns: Array<
    { role: "user" | "assistant" | "thought"; text: string } & {
      textState: ReturnType<typeof createRuntimeTextAccumulator>;
    }
  > = [];
  const seen = new Set<string>();
  const identifiedTurns = new Map<string, (typeof turns)[number]>();
  let turnStart = 0;
  let activeTurnId: string | undefined;
  for (const event of events) {
    if (event.parentThreadId || event.parentToolUseId) continue;
    const occurrence = event.eventId
      ? JSON.stringify([event.providerInstanceId, event.runtimeGenerationId, event.eventId])
      : undefined;
    if (occurrence && seen.has(occurrence)) continue;
    if (occurrence) seen.add(occurrence);
    if (event.type === "turn_started") {
      identifiedTurns.clear();
      turnStart = turns.length;
      activeTurnId = event.turnId;
      continue;
    }
    if (activeTurnId && event.turnId && activeTurnId !== event.turnId) continue;
    if (event.type === "turn_finished" && event.assistantTextSnapshot !== undefined) {
      const assistants = turns.slice(turnStart).filter((turn) => turn.role === "assistant");
      if (!assistants.length) {
        const textState = createRuntimeTextAccumulator();
        textState.add(event);
        turns.push({ role: "assistant", text: textState.text(), textState });
      } else {
        for (const [index, turn] of assistants.entries()) {
          turn.textState.add({
            ...event,
            assistantTextSnapshot: index === 0 ? event.assistantTextSnapshot : "",
          });
          turn.text = turn.textState.text();
        }
      }
      continue;
    }
    if (
      event.type !== "message_chunk" ||
      (event.role !== "user" &&
        event.role !== "assistant" &&
        !(includeThoughts && event.role === "thought"))
    )
      continue;
    const role = event.role as "user" | "assistant" | "thought";
    const key =
      event.itemId || event.streamId
        ? JSON.stringify([
            role,
            event.providerInstanceId ?? "",
            event.runtimeGenerationId ?? "",
            event.threadId ?? "",
            event.turnId ?? "",
            event.itemId ?? "",
            event.streamId ?? "",
          ])
        : undefined;
    const last = turns.at(-1);
    let turn =
      (key ? identifiedTurns.get(key) : undefined) ??
      (last?.role === role && turns.length > turnStart ? last : undefined);
    if (!turn) {
      turn = { role, text: "", textState: createRuntimeTextAccumulator(role) };
      turns.push(turn);
    }
    if (key) identifiedTurns.set(key, turn);
    turn.textState.add(event);
    turn.text = turn.textState.text();
  }
  return turns.filter((turn) => turn.text).map(({ role, text }) => ({ role, text }));
}
