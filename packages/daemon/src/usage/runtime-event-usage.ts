import type { RuntimeEvent, SessionUsageRecord } from "@agent-canvas/shared";

export type RecordRuntimeEventUsage<Result = unknown> = (
  sessionId: string,
  usage: Omit<SessionUsageRecord, "id" | "sessionId" | "timestamp" | "rawRef">,
  options?: { raw?: unknown; idSeed?: string; timestamp?: string },
) => Result;

/**
 * Persist canonical provider usage events into the reporting store.
 *
 * CLI ingestion may already have inserted the same record before emitting its
 * RuntimeEvent. The provider-owned usage id is forwarded as `idSeed`, so the
 * recorder's existing primary-key guard makes this safe for both paths.
 */
export function recordRuntimeEventUsage<Result>(
  event: RuntimeEvent,
  // Generic in the recorder's return so the one caller that has moved to the
  // worker can await its promise, while the callers still on the synchronous
  // recorder keep an ordinary value and need no change.
  recordUsage: RecordRuntimeEventUsage<Result>,
  context: { model?: string } = {},
): Result | undefined {
  if (event.type !== "usage") return undefined;

  const { id, sessionId: _sessionId, timestamp, rawRef: _rawRef, ...usage } = event.usage;
  return recordUsage(
    event.sessionId,
    {
      ...usage,
      runtimeAdapter: usage.runtimeAdapter ?? event.providerKind,
      model: usage.model ?? context.model,
    },
    {
      idSeed: id,
      timestamp: timestamp || event.timestamp,
      raw: {
        source: "runtime-event-usage",
        providerInstanceId: event.providerInstanceId,
        event,
      },
    },
  );
}
