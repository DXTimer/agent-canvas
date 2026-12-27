import type { RuntimeEvent, SessionStatus } from "@agent-canvas/shared";

// The terminal session statuses: reaching any of these means the session is done
// (no further input is expected), so a prior needs_attention parking is now
// stale. Mirrors the event-recorder's `stoppedAt` set — "stopping" is a
// transient, NON-terminal step and is intentionally excluded.
export const TERMINAL_SESSION_STATUSES: readonly SessionStatus[] = [
  "finished",
  "failed",
  "stopped",
];

export function isTerminalSessionStatus(status: SessionStatus): boolean {
  return TERMINAL_SESSION_STATUSES.includes(status);
}

/**
 * One action rather than two, because every branch below wants status and
 * attention applied TOGETHER or not at all. Handing out separate calls invited
 * them to be applied separately, which is the stale-badge bug — and once the
 * write is a hop away, two calls are two chances to interleave. The single
 * action maps to a single operation.
 */
export type RuntimeEventSessionStateInput = {
  sessionId: string;
  status?: SessionStatus;
  resolveAttention?: boolean;
};

type RuntimeEventSessionStateActions = {
  applySessionState: (input: RuntimeEventSessionStateInput) => Promise<void> | void;
  pendingInteractions?: (
    sessionId: string,
    excludingRequestId?: string,
    asyncOnly?: boolean,
  ) => boolean;
  sessionStatus?: (sessionId: string) => SessionStatus | undefined;
};

/**
 * Existing lifecycle reducer, evaluated inside the canonical append transaction.
 * Turn boundaries keep interactive sessions available. Exact native requests
 * resolve through their response lifecycle; generic review attention can clear
 * when no interactions remain. Child boundaries never own the parent outcome.
 */
export function runtimeEventSessionState(
  event: RuntimeEvent,
  actions: Omit<RuntimeEventSessionStateActions, "applySessionState">,
): RuntimeEventSessionStateInput | undefined {
  // Child lifecycle is activity inside this session, never authority to finish
  // the root or clear its outstanding interaction.
  if (
    (event.parentThreadId || (event.type === "message_chunk" && event.parentToolUseId)) &&
    ["turn_started", "turn_finished", "session_status"].includes(event.type)
  )
    return;
  // The human stop fence remains visible while acknowledged cleanup is pending.
  // Buffered starts, requests and activity cannot reactivate that worker.
  if (
    actions.sessionStatus?.(event.sessionId) === "stopping" &&
    !(event.type === "session_status" && isTerminalSessionStatus(event.status)) &&
    !(event.type === "error" && event.fatal)
  )
    return;
  // Events that trigger no branch must not reach the database at all: message
  // chunks are the bulk of the stream, and a round trip per chunk would put
  // more on the queue than this step takes off it.
  if (event.type === "approval_request" || event.type === "user_input_request") {
    return { sessionId: event.sessionId, status: "needs_attention" };
  }
  if (event.type === "turn_started") {
    const pending = actions.pendingInteractions?.(event.sessionId, undefined) ?? false;
    return {
      sessionId: event.sessionId,
      status: pending ? "needs_attention" : "running",
      resolveAttention: !pending,
    };
  }
  if (event.type === "child_work_status" && event.status === "in_progress") {
    // Provider-owned child work can begin while the parent turn is about to
    // close. Keep the durable session active (and reopen a stale disposition
    // through the central status transition) without clearing attention that
    // may still require the user alongside autonomous work.
    return {
      sessionId: event.sessionId,
      status: actions.pendingInteractions?.(event.sessionId) ? "needs_attention" : "running",
    };
  }
  if (event.type === "turn_finished") {
    if (actions.pendingInteractions?.(event.sessionId)) return;
    return { sessionId: event.sessionId, resolveAttention: true };
  }
  if (event.type === "error" && event.fatal && !event.parentThreadId)
    return { sessionId: event.sessionId, status: "failed" };
  if (event.type === "session_status") {
    const terminal = isTerminalSessionStatus(event.status);
    const pending = actions.pendingInteractions?.(event.sessionId) ?? false;
    return {
      sessionId: event.sessionId,
      status: !terminal && event.status === "running" && pending ? "needs_attention" : event.status,
      resolveAttention: terminal && !pending,
    };
  }
  if (
    (event.type === "user_input_resolved" || event.type === "approval_resolved") &&
    actions.pendingInteractions &&
    !actions.pendingInteractions(
      event.sessionId,
      event.type === "user_input_resolved" ? event.requestId : undefined,
    )
  ) {
    return {
      sessionId: event.sessionId,
      ...(actions.sessionStatus?.(event.sessionId) === "needs_attention"
        ? { status: "running" as const }
        : {}),
      resolveAttention: true,
    };
  }
}

/** Async port retained for callers; the worker uses the same pure decision inside its transaction. */
export async function applyRuntimeEventSessionState(
  event: RuntimeEvent,
  actions: RuntimeEventSessionStateActions,
): Promise<void> {
  const input = runtimeEventSessionState(event, actions);
  if (input) await actions.applySessionState(input);
}
